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
const prefetchedBooks = new Set(); // at most one prefetched section per book per session
const SUMMARY_VERSION = 5;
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
    // Never redivide an existing book with a general template: sections
    // belong to that book itself (real TOC or its own AI division).
    book.sectionsVersion = 2;
    changed = true;
  });
  if (changed) saveData();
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
  const firstPending = book.sections.find((s) => !(s.summaryVersion >= SUMMARY_VERSION));
  // Prefetch at most ONE section per book per session, and never while the
  // free AI quota is cooling down: prefetching everything burned the quota
  // before Hassan tapped Quiz/Cases himself.
  if (firstPending && !prefetchedBooks.has(book.id) && !aiQuotaActive() && summaryJobs.size === 0) {
    prefetchedBooks.add(book.id);
    ensureSectionSummary(book, firstPending);
    startSummaryJob(book, firstPending);
  }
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
  if (/pharma|pharmaceutical|pharmacognosy|medicinal chemistry|formulary|drug guide/.test(title)) return "pharmacy";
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
function topicWordsOf(section) {
  const topic = section.titleEn || SECTION_EN[section.title] || section.title;
  const stop = ["system", "diseases", "medicine", "disorders", "clinical", "general", "introduction", "and", "the"];
  return { topic, words: [...new Set(topic.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !stop.includes(w)))] };
}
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
        .filter((c) => c.item && c.item.title && !/\b(mice|mouse|rat|rats|osteopathic|circadian|natural products|in vitro|veterinary|canine|feline)\b/i.test(c.item.title))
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
function noteAiQuota(response) {
  // Pollinations free quota: 402 (and 429) mean stop asking, not retry harder.
  let waitMs = 60000;
  try {
    const retryAfter = parseInt(response.headers.get("retry-after") || "", 10);
    if (Number.isFinite(retryAfter) && retryAfter > 0) waitMs = Math.min(retryAfter * 1000, 5 * 60 * 1000);
  } catch {}
  aiQuotaUntil = Math.max(aiQuotaUntil, Date.now() + waitMs);
}
async function aiTextInner(prompt, options) {
  const opts = options || {};
  if (aiQuotaActive()) return "";
  const attempts = opts.attempts || 2;
  const timeoutMs = opts.timeoutMs || 45000;
  const backoffMs = opts.backoffMs == null ? 3000 : opts.backoffMs;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const r = await fetchWithTimeout("https://text.pollinations.ai/openai", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai-fast", messages: [{ role: "user", content: prompt }] })
      }, timeoutMs);
      if (r.status === 402 || r.status === 429) { noteAiQuota(r); return ""; }
      if (r.ok) {
        const d = await r.json();
        const text = d && d.choices && d.choices[0] && d.choices[0].message ? d.choices[0].message.content : "";
        if (text) return text;
      }
    } catch {}
    if (attempt < attempts - 1) await new Promise((res) => setTimeout(res, backoffMs * (attempt + 1)));
  }
  if (opts.getFallback === false || aiQuotaActive()) return "";
  try {
    // GET fallback: keep the instructions (head) and the format reminder
    // (tail); trim the middle (source excerpt), never the instructions.
    const trimmed = prompt.length > 6000 ? prompt.slice(0, 4000) + "\n...\n" + prompt.slice(-1800) : prompt;
    const r = await fetchWithTimeout("https://text.pollinations.ai/" + encodeURIComponent(trimmed) + "?model=openai-fast", null, 30000);
    if (r.status === 402 || r.status === 429) { noteAiQuota(r); return ""; }
    if (r.ok) { const text = await r.text(); if (text) return text; }
  } catch {}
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
async function sourceTextSummary(source) {
  const paras = sourceParagraphs(source.text);
  if (paras.length < 3) return null;
  // Translate 3 paragraphs at a time: fast, without hammering the endpoint.
  const translated = new Array(paras.length).fill("");
  for (let i = 0; i < paras.length; i += 3) {
    const batch = paras.slice(i, i + 3);
    const results = await Promise.all(batch.map((para) => translateEnAr(para)));
    results.forEach((ar, j) => { translated[i + j] = ar; });
  }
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
      const fromBook = await sourceTextSummary(source);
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
    const fromBook = await sourceTextSummary(source);
    if (fromBook) return fromBook;
  }
  if (aiQuotaActive()) return null;
  const titleEn = section.titleEn || SECTION_EN[section.title] || "";
  // ONE concise call, not 3 parallel batches: parallel requests to the free
  // Pollinations service trigger HTTP 402 rate-limiting, then retries and
  // the GET fallback stall for tens of seconds. Short lines keep 24 points
  // inside one complete, untruncated answer.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (aiQuotaActive()) return null;
    if (attempt) await new Promise((res) => setTimeout(res, 3000));
    const prompt =
      "Write a detailed medical study summary: exactly 24 numbered points covering, in order, definitions/anatomy/physiology/mechanisms (1-8), main diseases, symptoms, signs, investigations, differential diagnosis (9-16), treatment, complications, prevention, prognosis, exam pearls (17-24).\n" +
      "Book: \"" + book.title + "\". Section: " + section.title + (titleEn ? " / " + titleEn : "") + ".\n" +
      "FORMAT: each point is exactly two SHORT lines (max 18 words per line):\n" +
      "1) Arabic explanation line (English medical terms inside allowed).\n" +
      "English line for the same point.\n" +
      "Blank line between points. No markdown, headings, introduction or labels such as Arabic:/English:. After point 24 add 'Key Points:' then 6 bullet lines starting with '• ' in Arabic with English terms.\n" +
      (attempt ? "IMPORTANT: previous answer was rejected. Arabic mandatory in every point, all 24 points, finish every sentence.\n" : "") +
      (source
        ? "SOURCE: base content on this " + source.label + " text (\"" + source.title + "\"):\n" + source.text.slice(0, 2500) + "\n"
        : "SOURCE: use accurate general medical knowledge of this section. Do not claim to quote the book.\n") +
      "REMINDER: 24 points, Arabic line first then English line, short plain-text lines, complete sentences.";
    const raw = await aiText(prompt, { attempts: 1, timeoutMs: 30000, getFallback: false });
    const { body, keyPoints } = extractKeyPoints(stripMarkdown(raw));
    const check = validateSummaryText(body, 20);
    if (!check.ok) continue;
    const bullets = keyPoints.split("\n").map((line) => line.trim()).filter(Boolean);
    const examPoints = bullets.length >= 3
      ? bullets.map((line) => line.startsWith("•") ? line : "• " + line).join("\n")
      : check.clean.split("\n").filter((line) => /^\d+\)/.test(line.trim())).slice(0, 6)
          .map((line) => "• " + line.replace(/^\d+\)\s*/, "").split(":")[0]).join("\n");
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
function ensureSectionSummary(book, section) {
  // Migrate old saved data once; never delete an AI summary.
  delete section._summaryLoading;
  if (section.longSummary) {
    if (!section.summary || section.summary.length < section.longSummary.length) section.summary = section.longSummary;
    delete section.longSummary;
    if (!section.summaryVersion || section.summaryVersion < SUMMARY_VERSION) { section.summaryVersion = 1; section.summaryBookText = false; section.summarySource = section.summarySource || "ai"; }
  }
  if (!section.summary || section.summary.includes("شرح مختلط عربي وإنجليزي")) {
    const generated = generateSectionSummary(book, section);
    section.summary = generated.summary;
    section.examPoints = generated.examPoints;
    section.summaryVersion = 1;
    section.summarySource = "local";
    saveData();
  } else if (!section.summaryVersion) {
    section.summaryVersion = 1;
    section.summarySource = section.summarySource || "local";
  }
}
function startSummaryJob(book, section, force) {
  const key = book.id + ":" + section.id;
  if (summaryJobs.has(key)) return summaryJobs.get(key);
  if (!navigator.onLine) return null;
  if (!force && section.summaryVersion >= SUMMARY_VERSION) return null;
  if (!force && section.summaryFailedAt && Date.now() - section.summaryFailedAt < 10 * 60 * 1000) return null;
  const job = (async () => {
    try {
      const result = await aiGenerateLongSummary(book, section);
      if (result && !(section.summaryBookText && !result.bookText)) {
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
        // No chaining to the next section: that burned the free AI quota.
      } else {
        // Quota failure: allow retry as soon as the cooldown ends, not in 10 min.
        section.summaryFailedAt = aiQuotaActive() ? aiQuotaUntil - 10 * 60 * 1000 : Date.now();
        saveData();
        if (view.name === "section" && view.sectionId === section.id)
          toast(aiQuotaActive() ? aiQuotaMessage() : "Could not prepare the long summary now. The saved summary is still available.");
      }
    } catch {
      section.summaryFailedAt = aiQuotaActive() ? aiQuotaUntil - 10 * 60 * 1000 : Date.now();
      saveData();
    } finally {
      summaryJobs.delete(key);
      if (view.name === "section" && view.bookId === book.id && view.sectionId === section.id) render();
    }
    return section.summaryVersion >= SUMMARY_VERSION;
  })();
  summaryJobs.set(key, job);
  return job;
}
async function waitForSummary(book, section, maxWaitMs) {
  // PDF never blocks (maxWaitMs 0): saved summary now, long summary in the
  // background with a toast. Quiz/cases pass a wait budget so questions are
  // generated from the finished summary, not the old short one; on timeout
  // they proceed with the latest saved summary.
  ensureSectionSummary(book, section);
  const job = startSummaryJob(book, section);
  if (job && maxWaitMs) {
    toast("Preparing summary...");
    await withDeadline(job, maxWaitMs);
  } else if (job) toast("Preparing long summary in the background...");
  else if (aiQuotaActive() && !(section.summaryVersion >= SUMMARY_VERSION)) toast(aiQuotaMessage());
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
    const text = await aiText(prompt + exclude, { attempts: 2, timeoutMs: 45000, getFallback: false });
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
async function aiBookSections(title) {
  if (!navigator.onLine) return null;
  try {
    const text = await aiText("List the main sections of the specific book \"" + title + "\" according to that book's OWN table of contents and its own field. First identify the book's field from its title (for example pharmacy, human medicine, dentistry, nursing, veterinary, or a specialty such as cardiology or pharmacology) and divide it the way THAT book is divided. Pharmacy books are divided differently from human-medicine books, and specialty books follow their specialty: do NOT apply a general medical division (organ/system sections) unless this book itself is divided that way. Main sections only, not subsections, no fixed number of sections, and do not invent generic sections that are not in this book. Return ONLY a JSON array of objects with the Arabic section name and its English name, e.g. [{\"ar\":\"القلب و الأوعية\",\"en\":\"Cardiology\"}]. No other text.");
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) return null;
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
    return sections.length >= 3 && sections.every((section) => section.en) ? sections : null;
  } catch { return null; }
}


function generateSectionSummary(book, section) {
  const title = section.title;
  const topics = [
    [/جلدية|جلد|dermat|skin/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي تركيب الجلد ووظائفه والأمراض الجلدية الشائعة من أكزيما وصدفية وعدوى وأورام، مع وصف الآفة الجلدية بدقة لأنه مفتاح التشخيص.`,
      examPoints: "• وصف الآفة: الحجم واللون والسطح والتوزيع.\n• الصدفية: قشور فضية على بقع حمراء بالمرفقين والركبتين.\n• أي شامة تتغير في الحجم أو اللون أو تنزف تحتاج فحصًا.\n• الحكة الليلية الشديدة مع إصابة بين الأصابع: جرب.",
      points: [
      ["1) تركيب الجلد: البشرة طبقة سطحية متجددة تحمي من الجفاف والميكروبات، والأدمة تحتها فيها الأوعية والأعصاب والغدد، والدهن تحت الجلد يعزل ويخزن الطاقة.", "Skin structure: The epidermis is a renewing surface layer protecting against dryness and microbes; the dermis below holds vessels, nerves, and glands; subcutaneous fat insulates and stores energy."],
      ["2) وصف الآفة: حدد النوع (بقعة أو حطاطة أو لويحة أو حويصلة أو قرحة) والحجم واللون والسطح والحدود والتوزيع، فالوصف الدقيق يضيق التشخيص أكثر من أي فحص.", "Describing lesions: Define type (macule, papule, plaque, vesicle, ulcer), size, color, surface, borders, and distribution; precise description narrows diagnosis more than any test."],
      ["3) الأكزيما: التهاب جلدي حاك مع جفاف واحمرار، التأتبية منها ترتبط بالربو وحساسية الأنف وتظهر بثنيات المرفق والركبة، وعلاجها الترطيب وتجنب المهيجات والكورتيزون الموضعي عند الالتهاب.", "Eczema: Itchy inflamed dry red skin; the atopic type links with asthma and hay fever and favors elbow and knee folds. Treatment is moisturizers, avoiding irritants, and topical steroids for flares."],
      ["4) الصدفية: بقع حمراء محددة بقشور فضية على المرفقين والركبتين وفروة الرأس، وقد تصيب الأظافر والمفاصل، وهي مناعية مزمنة تعالج بمراهم فيتامين د والكورتيزون والعلاج الضوئي والأدوية المناعية للحالات الشديدة.", "Psoriasis: Well-defined red plaques with silvery scale on elbows, knees, and scalp, sometimes nails and joints. It is chronic immune disease treated with vitamin D and steroid creams, phototherapy, and immune drugs when severe."],
      ["5) حب الشباب: انسداد والتهاب بصيلات الشعر والغدد الدهنية بالوجه والظهر في المراهقة، يعالج بمراهم الريتينويد وبنزويل بيروكسيد ومضادات حيوية، والإيزوتريتينوين للحالات الشديدة مع حذر الحمل.", "Acne: Blocked inflamed hair follicles and sebaceous glands of face and back in adolescence, treated with retinoid creams, benzoyl peroxide, and antibiotics; isotretinoin for severe cases with pregnancy caution."],
      ["6) عدوى الجلد البكتيرية: القوباء قشور عسلية حول الفم والأنف، والتهاب النسيج الخلوي احمرار مؤلم منتشر مع حمى يحتاج مضادًا حيويًا، والخراج تجمع صديد يحتاج فتحًا وتصريفًا.", "Bacterial skin infection: Impetigo gives honey-colored crusts around mouth and nose; cellulitis is spreading painful redness with fever needing antibiotics; an abscess is a pus collection needing incision and drainage."],
      ["7) العدوى الفطرية والفيروسية: التينيا بقع حلقية بحافة نشطة وقشور، والهربس حويصلات مؤلمة متجمعة، والثآليل نمو فيروسي خشن، والجرب حكة ليلية شديدة بين الأصابع والمعصمين.", "Fungal and viral infection: Tinea gives ring-shaped scaly patches with an active edge; herpes gives grouped painful vesicles; warts are rough viral growths; scabies causes severe night itching between fingers and wrists."],
      ["8) الشرى والحساسية: بقع مرتفعة حاكة تظهر وتختفي خلال ساعات بسبب الهيستامين، وتعالج بمضادات الهيستامين، وإن صاحبها تورم شفاه أو ضيق نفس فهي حساسية مفرطة تعالج بالأدرينالين فورًا.", "Urticaria and allergy: Raised itchy wheals appearing and fading within hours from histamine, treated with antihistamines; with lip swelling or breathlessness it is anaphylaxis treated immediately with adrenaline."],
      ["9) أورام الجلد: سرطان الخلايا القاعدية عقدة لؤلؤية بطيئة، والحرشفية قرحة لا تلتئم، والميلانوما شامة غير متناظرة متغيرة اللون والحجم وقد تنتشر، والاستئصال المبكر مع فحص الأنسجة هو الأساس.", "Skin tumors: Basal cell cancer is a slow pearly nodule; squamous cell is a non-healing ulcer; melanoma is an asymmetric changing mole that can spread. Early excision with histology is the basis."],
      ["10) الحروق والقرح: عمق الحرق يحدد علاجه وندباته، وقرح الساق الوريدية عند الكاحل مع دوالي وتورم، وقرح القدم السكرية خطيرة لضعف الإحساس والدورة، والوقاية والعناية بالجرح أساسية.", "Burns and ulcers: Burn depth decides treatment and scarring; venous leg ulcers sit at the ankle with varicose veins and swelling; diabetic foot ulcers are dangerous from poor sensation and circulation. Prevention and wound care are essential."],
      ["11) الشعر والأظافر: الثعلبة بقع صلع دائرية مناعية، وتساقط الشعر له أسباب هرمونية وغذائية ودوائية، وتغير الأظافر يعكس أمراضًا جلدية كالصدفية أو عامة كفقر الدم وأمراض الرئة والقلب.", "Hair and nails: Alopecia areata gives round immune bald patches; hair loss has hormonal, nutritional, and drug causes; nail changes reflect skin disease such as psoriasis or systemic disease such as anemia, lung, and heart disease."],
      ["12) العلاج الموضعي: اختيار القاعدة (مرهم للجاف وكريم للرطب) وقوة الكورتيزون ومكان الاستخدام يحدد الفاعلية والآثار، وكورتيزون الوجه والثنيات يجب أن يكون ضعيفًا وقصير المدة.", "Topical treatment: Base choice (ointment for dry, cream for moist), steroid strength, and site decide efficacy and side effects; face and fold steroids must be weak and short term."]
      ]
    }],
    [/نفسي|psychiatr|mental/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي الاضطرابات النفسية من اكتئاب وقلق وذهان واضطراب ثنائي القطب، مع فحص الحالة العقلية وتقييم خطر الانتحار والعلاج الدوائي والنفسي.`,
      examPoints: "• اسأل دائمًا عن أفكار الانتحار والخطة والوسيلة.\n• الاكتئاب: مزاج منخفض وفقدان اهتمام أسبوعين على الأقل.\n• الهوس: مزاج مرتفع وقلة نوم وكلام سريع واندفاع.\n• استبعد سببًا عضويًا قبل تشخيص نفسي.",
      points: [
      ["1) فحص الحالة العقلية: المظهر والسلوك والكلام والمزاج والأفكار والإدراك والاستبصار والحكم، بترتيب ثابت، وهو أساس التشخيص النفسي قبل أي فحص.", "Mental state examination: Appearance, behavior, speech, mood, thoughts, perception, insight, and judgment in fixed order; it is the basis of psychiatric diagnosis before any test."],
      ["2) الاكتئاب: مزاج منخفض وفقدان اهتمام وطاقة أسبوعين على الأقل مع اضطراب نوم وشهية وتركيز وشعور بالذنب، ويعالج بالعلاج النفسي ومضادات الاكتئاب حسب الشدة.", "Depression: Low mood with loss of interest and energy for at least two weeks, disturbed sleep, appetite, and concentration, and guilt; treated with psychotherapy and antidepressants by severity."],
      ["3) القلق ونوبات الهلع: خوف وتوتر مستمر مع أعراض جسدية كخفقان وتعرق، ونوبة الهلع ذروة خوف مفاجئة تقلد الجلطة القلبية، ويعالج بالعلاج المعرفي السلوكي ومضادات اكتئاب معينة.", "Anxiety and panic: Persistent fear and tension with physical symptoms such as palpitations and sweating; panic attacks peak suddenly and mimic heart attacks. Treatment is cognitive behavioral therapy and certain antidepressants."],
      ["4) الفصام والذهان: هلاوس سمعية وضلالات واضطراب تفكير وانسحاب اجتماعي، ويعالج بمضادات الذهان مع تأهيل نفسي واجتماعي، والتدخل المبكر يحسن المآل.", "Schizophrenia and psychosis: Auditory hallucinations, delusions, thought disorder, and social withdrawal, treated with antipsychotics plus psychological and social rehabilitation; early intervention improves outcome."],
      ["5) اضطراب ثنائي القطب: نوبات هوس بمزاج مرتفع وقلة حاجة للنوم وكلام سريع واندفاع وإنفاق، تتناوب مع اكتئاب، ويعالج بمثبتات مزاج كالليثيوم مع مراقبة مستواه ووظائف الكلى والدرقية.", "Bipolar disorder: Manic episodes of elevated mood, reduced need for sleep, rapid speech, impulsivity, and spending, alternating with depression; treated with mood stabilizers such as lithium with level, kidney, and thyroid monitoring."],
      ["6) خطر الانتحار: اسأل مباشرة عن الأفكار والخطة والوسيلة والنية وعوامل الحماية، فالسؤال لا يزرع الفكرة، والخطر العالي يستدعي حماية فورية وعدم ترك المريض وحده.", "Suicide risk: Ask directly about thoughts, plan, means, intent, and protective factors; asking does not plant the idea. High risk needs immediate protection and not leaving the patient alone."],
      ["7) الوسواس القهري واضطراب ما بعد الصدمة: أفكار متكررة مزعجة وأفعال قهرية لتخفيفها، أو إعادة معايشة صدمة مع كوابيس وتجنب ويقظة مفرطة، ويعالجان بالعلاج النفسي المتخصص ومضادات الاكتئاب.", "OCD and PTSD: Recurrent intrusive thoughts with compulsive acts to relieve them, or reliving trauma with nightmares, avoidance, and hypervigilance; both treated with specialized psychotherapy and antidepressants."],
      ["8) اضطرابات الأكل: فقدان الشهية العصبي خوف من الوزن ونقص شديد يهدد القلب والأملاح، والنهام نوبات أكل وقيء متعمد، ويحتاجان فريقًا طبيًا ونفسيًا وغذائيًا.", "Eating disorders: Anorexia nervosa is fear of weight with severe loss threatening heart and electrolytes; bulimia is binge eating with self-induced vomiting. Both need medical, psychological, and nutritional teams."],
      ["9) الإدمان والانسحاب: الكحول والمهدئات انسحابها قد يسبب تشنجات وهذيانًا مهددًا للحياة فيحتاج إشرافًا طبيًا، والأفيونات انسحابها مؤلم نادرًا ما يقتل، والعلاج يجمع الدواء والدعم النفسي والاجتماعي.", "Addiction and withdrawal: Alcohol and sedative withdrawal can cause seizures and life-threatening delirium needing medical supervision; opioid withdrawal is painful but rarely fatal. Treatment combines medication with psychological and social support."],
      ["10) الخرف والهذيان: الهذيان اضطراب وعي حاد متقلب بسبب عضوي كعدوى أو دواء ويعالج سببه، والخرف تدهور ذاكرة وإدراك تدريجي مزمن كألزهايمر، والتمييز بينهما أساسي.", "Dementia and delirium: Delirium is acute fluctuating consciousness from an organic cause such as infection or drugs, treated by its cause; dementia is gradual chronic memory and cognition decline such as Alzheimer disease. Distinguishing them is essential."],
      ["11) أدوية نفسية وآثارها: مضادات الذهان قد تسبب تيبسًا وارتعاشًا وزيادة وزن وسكري، ومضادات الاكتئاب تحتاج أسابيع للفاعلية، والليثيوم ضيق هامش الأمان، فالمتابعة والتحاليل جزء من العلاج.", "Psychiatric drugs and effects: Antipsychotics may cause stiffness, tremor, weight gain, and diabetes; antidepressants need weeks to work; lithium has a narrow safety margin. Monitoring and tests are part of treatment."],
      ["12) أسباب عضوية مقلدة: قصور الدرقية يقلد الاكتئاب، وفرطها يقلد القلق والهوس، ونقص ب12 وأورام المخ والأدوية قد تسبب ذهانًا وخرفًا، فالفحص والتحاليل الأساسية قبل إغلاق التشخيص.", "Organic mimics: Hypothyroidism mimics depression, hyperthyroidism mimics anxiety and mania, and B12 deficiency, brain tumors, and drugs can cause psychosis and dementia; examination and basic tests precede closing the diagnosis."]
      ]
    }],
    [/عيون|عين|ophthalm|eye/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي تركيب العين وأمراضها من ضعف إبصار ومياه بيضاء وزرقاء والتهابات وشبكية، مع علامات الخطر التي تهدد البصر وتحتاج إحالة فورية.`,
      examPoints: "• فقدان بصر مفاجئ أو ألم شديد مع احمرار: طارئ.\n• الجلوكوما الحادة: ألم وغثيان وحدقة متسعة ثابتة.\n• المياه البيضاء: ضعف بصر تدريجي غير مؤلم.\n• افحص حدة البصر لكل عين على حدة دائمًا.",
      points: [
      ["1) تركيب العين: القرنية والعدسة تركز الضوء على الشبكية، والقزحية تنظم الحدقة، والجسم الزجاجي يملأ العين، والعصب البصري ينقل الإشارة للمخ.", "Eye structure: Cornea and lens focus light on the retina, iris regulates the pupil, vitreous fills the eye, and the optic nerve carries the signal to the brain."],
      ["2) فحص العين: حدة البصر لكل عين منفصلة أولًا، ثم مجال البصر وحركة العين والحدقة والضغط داخل العين وقاع العين بالمنظار، بترتيب لا يفوت علامة خطر.", "Eye examination: Visual acuity for each eye separately first, then visual field, eye movements, pupils, intraocular pressure, and funduscopy, in an order missing no danger sign."],
      ["3) أخطاء الانكسار: قصر النظر يضعف البعيد وطول النظر يجهد القريب والاستجماتزم يشوه الصورة، وتصحح بالنظارات أو العدسات أو الليزر، وفحص الأطفال المبكر يمنع كسل العين.", "Refractive errors: Myopia blurs distance, hyperopia strains near vision, astigmatism distorts the image; corrected by glasses, lenses, or laser. Early child screening prevents lazy eye."],
      ["4) المياه البيضاء: عتامة عدسة العين تضعف البصر تدريجيًا دون ألم مع وهج حول الأنوار، وعلاجها استبدال العدسة جراحيًا، وهي أشيع سبب قابل للعلاج للعمى.", "Cataract: Lens opacity gradually dims vision without pain, with glare around lights; treated by surgical lens replacement. It is the commonest treatable cause of blindness."],
      ["5) الجلوكوما: ارتفاع ضغط العين يتلف العصب البصري، المزمنة صامتة تضيق مجال البصر تدريجيًا، والحادة ألم شديد واحمرار وغثيان وحدقة متسعة ثابتة وهي طارئة تهدد البصر.", "Glaucoma: Raised eye pressure damages the optic nerve; chronic type silently narrows the visual field, acute type gives severe pain, redness, nausea, and a fixed dilated pupil and is a sight-threatening emergency."],
      ["6) العين الحمراء: التهاب الملتحمة إفرازات وحكة دون ضعف بصر غالبًا، أما الألم وضعف البصر وحساسية الضوء فتعني التهاب قزحية أو قرنية أو جلوكوما وتحتاج تخصصًا عاجلًا.", "Red eye: Conjunctivitis gives discharge and itching usually without vision loss; pain, reduced vision, and light sensitivity mean iritis, keratitis, or glaucoma needing urgent specialist care."],
      ["7) الشبكية والسكري: السكري يضر أوعية الشبكية بنزيف وإفرازات وتورم بقعة، والفحص الدوري لقاع العين والليزر والحقن داخل العين يمنع العمى، وضبط السكر والضغط أساس الوقاية.", "Retina and diabetes: Diabetes damages retinal vessels with bleeding, exudates, and macular edema; regular fundus screening, laser, and intraocular injections prevent blindness. Sugar and pressure control are the basis of prevention."],
      ["8) انفصال الشبكية: ومضات ضوئية وأجسام عائمة جديدة وستارة سوداء تزحف على مجال البصر، وهو طارئ جراحي كلما أسرع إصلاحه حفظ البصر أكثر.", "Retinal detachment: Flashes, new floaters, and a black curtain creeping over the visual field; it is a surgical emergency, and faster repair preserves more vision."],
      ["9) الحول وكسل العين: انحراف محوري العينين في الطفولة يجعل المخ يتجاهل عينًا فتضعف، وعلاجه المبكر بالنظارة وتغطية العين السليمة أو الجراحة ينقذ البصر.", "Squint and lazy eye: Misaligned eyes in childhood make the brain ignore one eye, weakening it; early glasses, patching the good eye, or surgery saves vision."],
      ["10) إصابات العين: الجسم الغريب والخدش القرني مؤلمان مع دمع وحساسية ضوء، والإصابة النافذة والكيميائية طارئتان: اغسل الكيميائي بماء وفير فورًا ولا تضغط على النافذة.", "Eye injuries: Foreign body and corneal scratch are painful with tearing and light sensitivity; penetrating and chemical injuries are emergencies: irrigate chemical injury with plenty of water immediately and never press a penetrating eye."],
      ["11) أمراض الجفن والدمع: الشعيرة التهاب مؤلم بحافة الجفن، والبردة كتلة غير مؤلمة، وانسداد القناة الدمعية دمع مستمر والتهابات متكررة، وترهل الجفن قد يحجب البصر.", "Lid and tear disease: Stye is a painful lid-edge infection, chalazion a painless lump, blocked tear duct causes constant watering and recurrent infection, and drooping lid may block vision."],
      ["12) علامات خطر عامة: فقدان بصر مفاجئ قد يعني جلطة شبكية أو مخية، وازدواج الرؤية قد يعني شلل عصب أو ورمًا، فالعين نافذة على المخ والأوعية ولا تعالج منعزلة.", "General danger signs: Sudden vision loss may mean retinal or brain clot; double vision may mean nerve palsy or tumor. The eye is a window on brain and vessels and is not treated in isolation."]
      ]
    }],
    [/أنف|أذن|حنجرة|ent|ear|nose|throat/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي أمراض الأذن والأنف والحنجرة من التهابات وسمع ودوخة ونزيف أنف وبحة صوت، مع علامات الخطر في مجرى الهواء والسمع.`,
      examPoints: "• بحة صوت أكثر من 3 أسابيع تحتاج منظار حنجرة.\n• نزيف الأنف: اضغط الجزء اللين وانحنِ للأمام.\n• فقدان سمع مفاجئ طارئ يحتاج تقييمًا سريعًا.\n• صرير أو اختناق: مجرى هواء أولًا.",
      points: [
      ["1) تشريح المنطقة: الأذن الخارجية والوسطى والداخلية تنقل الصوت وتحفظ التوازن، والأنف يرشح الهواء ويرطبه ويشمه، والحنجرة للصوت وحماية مجرى الهواء أثناء البلع.", "Regional anatomy: Outer, middle, and inner ear transmit sound and keep balance; the nose filters, humidifies, and smells air; the larynx makes voice and protects the airway during swallowing."],
      ["2) التهاب الأذن الوسطى: ألم وحمى وضعف سمع بعد نزلة برد خاصة بالأطفال، وقد يثقب طبلة الأذن فيسيل صديد ويخف الألم، ويعالج بمسكنات ومضاد حيوي عند الحاجة.", "Otitis media: Pain, fever, and hearing loss after a cold, especially in children; the eardrum may perforate, draining pus and easing pain. Treated with analgesics and antibiotics when needed."],
      ["3) ضعف السمع: توصيلي من شمع أو سوائل أو ثقب طبلة، وحسي عصبي من تلف القوقعة أو العصب مع تقدم العمر والضوضاء، وقياس السمع يفرق بينهما ويوجه العلاج والسماعات.", "Hearing loss: Conductive from wax, fluid, or perforated drum; sensorineural from cochlea or nerve damage with age and noise. Audiometry separates them and guides treatment and hearing aids."],
      ["4) الدوخة والدوار: دوار الوضعية نوبات قصيرة مع حركة الرأس، والتهاب العصب الدهليزي دوار شديد أيامًا، ومرض منيير دوار وطنين وضعف سمع متقلب، والدوار مع ضعف أو ازدواج رؤية قد يكون مخيًا.", "Vertigo: Positional vertigo gives brief attacks with head movement; vestibular neuritis gives severe vertigo for days; Meniere disease gives vertigo, tinnitus, and fluctuating hearing. Vertigo with weakness or double vision may be cerebral."],
      ["5) التهاب الجيوب الأنفية: احتقان وإفرازات وألم وجه بعد برد، أغلبه فيروسي يتحسن وحده، والبكتيري يستمر أو يسوء بعد تحسن، ومضاعفاته حول العين والمخ نادرة خطيرة.", "Sinusitis: Congestion, discharge, and facial pain after a cold; mostly viral and self-limited, bacterial when persistent or worsening after improvement. Eye and brain complications are rare but serious."],
      ["6) نزيف الأنف: أغلبه من مقدمة الحاجز الأنفي، وعلاجه الجلوس والانحناء للأمام والضغط على الجزء اللين ربع ساعة دون نفخ، واستمراره أو تكراره يحتاج كيًا أو تقييمًا.", "Epistaxis: Mostly from the front of the nasal septum; sit, lean forward, and pinch the soft part for fifteen minutes without blowing. Persistent or recurrent bleeding needs cautery or evaluation."],
      ["7) التهاب اللوز والحلق: ألم بلع وحمى وبقع بيضاء قد تكون بكتيرية تعالج بمضاد، والفيروسي مع سعال ورشح، والخراج حول اللوزة يزيح اللهاة ويصعب فتح الفم ويحتاج تصريفًا.", "Tonsillitis and sore throat: Painful swallowing, fever, and white spots may be bacterial needing antibiotics; viral comes with cough and runny nose. Peritonsillar abscess shifts the uvula, limits mouth opening, and needs drainage."],
      ["8) بحة الصوت: التهاب حنجرة حاد من عدوى أو إجهاد صوت يتحسن بالراحة، وبحة أكثر من ثلاثة أسابيع خاصة عند مدخن تحتاج منظارًا لاستبعاد ورم الحنجرة.", "Hoarseness: Acute laryngitis from infection or voice strain improves with rest; hoarseness over three weeks, especially in a smoker, needs laryngoscopy to exclude laryngeal cancer."],
      ["9) الشخير وانقطاع النفس النومي: انسداد مجرى الهواء أثناء النوم يسبب شخيرًا وتوقف تنفس ونعاسًا نهاريًا ويرفع ضغط الدم وخطر القلب، ويعالج بإنقاص الوزن وجهاز ضغط هوائي أو جراحة مختارة.", "Snoring and sleep apnea: Airway obstruction in sleep causes snoring, breathing pauses, and daytime sleepiness, raising blood pressure and heart risk; treated by weight loss, CPAP, or selected surgery."],
      ["10) أجسام غريبة وطوارئ هواء: جسم غريب بالأنف أو الأذن عند طفل يزال بأدوات مناسبة دون دفع أعمق، والاختناق والصرير وتورم الحنجرة طوارئ مجرى هواء قبل أي فحص.", "Foreign bodies and airway emergencies: Nasal or ear foreign bodies in children are removed with proper instruments without pushing deeper; choking, stridor, and laryngeal swelling are airway emergencies before any examination."],
      ["11) الحساسية واللحميات: التهاب أنف تحسسي عطس وحكة وإفراز مائي مع موسم أو غبار، ولحميات الأنف تسد التنفس وتضعف الشم وتعالج ببخاخات كورتيزون أو جراحة.", "Allergy and polyps: Allergic rhinitis gives sneezing, itching, and watery discharge with season or dust; nasal polyps block breathing and smell, treated with steroid sprays or surgery."],
      ["12) أورام الرأس والرقبة: كتلة رقبة مستمرة أو قرحة فم لا تلتئم أو بحة طويلة أو نزيف أنف متكرر من جهة واحدة علامات تحتاج فحصًا ومنظارًا وخزعة مبكرة.", "Head and neck tumors: Persistent neck lump, non-healing mouth ulcer, long hoarseness, or recurrent one-sided nosebleed need examination, endoscopy, and early biopsy."]
      ]
    }],
    [/نساء|توليد|حمل|obstetric|gynecol|pregnan/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي الحمل والولادة وأمراض النساء من اضطراب دورة وعقم وأورام، مع طوارئ الحمل والنزيف التي تهدد الأم والجنين.`,
      examPoints: "• نزيف أو ألم بطن في الحمل: استبعد حملًا خارج الرحم.\n• تسمم الحمل: ضغط عالٍ وبروتين بالبول بعد الأسبوع 20.\n• حمض الفوليك قبل الحمل يمنع عيوب الأنبوب العصبي.\n• نزيف بعد الولادة أشيع سبب وفاة أمهات قابل للمنع.",
      points: [
      ["1) الدورة الشهرية: هرمونات النخامية والمبيض تنظم الإباضة وبطانة الرحم، واضطرابها قد يكون من الغدة الدرقية أو تكيس المبايض أو الحمل، وهو أول ما يستبعد عند تأخر الدورة.", "Menstrual cycle: Pituitary and ovarian hormones regulate ovulation and the uterine lining; disturbance may come from thyroid disease, polycystic ovaries, or pregnancy, the first thing to exclude with a late period."],
      ["2) الحمل الطبيعي: متابعة الضغط والسكر والوزن ونمو الجنين بالموجات فوق الصوتية، وحمض الفوليك قبل الحمل وأوله يمنع عيوب الأنبوب العصبي، وتجنب التدخين والكحول وأدوية مشوهة.", "Normal pregnancy: Monitor pressure, sugar, weight, and fetal growth by ultrasound; folic acid before and early in pregnancy prevents neural tube defects. Avoid smoking, alcohol, and teratogenic drugs."],
      ["3) الحمل خارج الرحم: انغراس البويضة بقناة فالوب غالبًا، يسبب ألمًا ونزيفًا وتأخر دورة وقد ينفجر بنزيف داخلي مهدد للحياة، ويشخص بهرمون الحمل والموجات ويعالج دوائيًا أو جراحيًا.", "Ectopic pregnancy: Implantation usually in the fallopian tube causes pain, bleeding, and late period and may rupture with life-threatening internal bleeding; diagnosed by pregnancy hormone and ultrasound, treated medically or surgically."],
      ["4) تسمم الحمل: ضغط مرتفع وبروتين بالبول بعد الأسبوع العشرين مع صداع واضطراب بصر وألم أعلى البطن، وقد يتطور لتشنجات، وعلاجه ضبط الضغط وكبريتات المغنيسيوم والولادة في الوقت المناسب.", "Preeclampsia: High pressure and urine protein after week 20 with headache, visual disturbance, and upper abdominal pain, possibly progressing to seizures; treated with pressure control, magnesium sulfate, and timely delivery."],
      ["5) سكري الحمل: مقاومة أنسولين الحمل ترفع سكر الدم فيكبر الجنين وتتعسر الولادة، ويكشف باختبار تحمل الجلوكوز ويعالج بغذاء ورياضة وأنسولين عند الحاجة ومتابعة بعد الولادة.", "Gestational diabetes: Pregnancy insulin resistance raises sugar, enlarging the fetus and complicating delivery; detected by glucose tolerance testing, treated with diet, exercise, and insulin when needed, with follow-up after birth."],
      ["6) الولادة ومراحلها: اتساع عنق الرحم ثم خروج الجنين ثم المشيمة، ومتابعة نبض الجنين وانقباضات الرحم تكشف تعثر الولادة أو ضيق الجنين، والقيصرية لإنقاذ الأم أو الجنين عند الخطر.", "Labour stages: Cervical dilation, then birth of the baby, then the placenta; monitoring fetal heart and contractions detects obstructed labour or fetal distress. Cesarean section rescues mother or baby when at risk."],
      ["7) نزيف ما بعد الولادة: أشيع أسبابه ارتخاء الرحم، ثم جروح وبقايا مشيمة واضطراب تجلط، وعلاجه تدليك الرحم وأدوية قابضة ونقل دم وجراحة عند الحاجة دون تأخير.", "Postpartum hemorrhage: Commonest cause is uterine atony, then tears, retained placenta, and clotting disorders; treated with uterine massage, uterotonic drugs, transfusion, and surgery when needed without delay."],
      ["8) العقم: أسبابه من الإباضة أو قنوات فالوب أو الرحم أو الحيوانات المنوية، ويقيم الزوجان معًا بتحليل سائل منوي وهرمونات وتصوير قنوات، والعلاج من أدوية إباضة لأطفال الأنابيب.", "Infertility: Causes include ovulation, tubes, uterus, or sperm; both partners are assessed with semen analysis, hormones, and tubal imaging. Treatment ranges from ovulation drugs to IVF."],
      ["9) تكيس المبايض: اضطراب إباضة وزيادة هرمونات ذكورة وشعر زائد وحب شباب وسمنة ومقاومة أنسولين، ويعالج بإنقاص الوزن ومنظمات دورة وأدوية إباضة عند رغبة الحمل.", "Polycystic ovaries: Ovulation disturbance, excess androgens, excess hair, acne, obesity, and insulin resistance; treated with weight loss, cycle regulators, and ovulation drugs when pregnancy is desired."],
      ["10) أورام النساء: سرطان عنق الرحم يقيه التطعيم ضد فيروس الورم الحليمي ومسحة عنق الرحم، وسرطان بطانة الرحم يظهر بنزيف بعد انقطاع الطمث، والمبيض صامت غالبًا حتى يتقدم.", "Gynecological cancers: Cervical cancer is prevented by HPV vaccination and Pap screening; endometrial cancer presents with postmenopausal bleeding; ovarian cancer is often silent until advanced."],
      ["11) التهابات الحوض والمهبل: إفرازات وحكة أو رائحة وألم حوض وحمى، والأمراض المنقولة جنسيًا قد تسبب عقمًا وحملًا خارج الرحم، والعلاج مضادات وعلاج الشريك والوقاية بالواقي.", "Pelvic and vaginal infections: Discharge, itching or odor, pelvic pain, and fever; sexually transmitted infections can cause infertility and ectopic pregnancy. Treatment is antimicrobials, partner treatment, and condom prevention."],
      ["12) تنظيم الأسرة وانقطاع الطمث: وسائل منع الحمل هرمونية ولولب وواقٍ وتعقيم تختار حسب صحة المرأة، وانقطاع الطمث هبات ساخنة وجفاف وهشاشة عظام تعالج بنمط حياة وهرمونات لحالات مختارة بحذر.", "Contraception and menopause: Methods include hormonal, intrauterine device, condoms, and sterilization chosen by the woman's health; menopause brings hot flushes, dryness, and osteoporosis, treated with lifestyle and hormones in selected cases with caution."]
      ]
    }],
    [/أطفال|حديثي الولادة|pediatric|paediatric|neonat/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي نمو الأطفال وتغذيتهم وتطعيماتهم وأمراضهم الشائعة وطوارئهم، مع علامات الخطر التي تستدعي إحالة فورية.`,
      examPoints: "• علامات خطر: خمول، رفض رضاعة، صعوبة تنفس، تشنج.\n• الجفاف عند الإسهال يقتل: محاليل معالجة الجفاف أولًا.\n• الحمى عند رضيع أقل من 3 أشهر تحتاج تقييمًا عاجلًا.\n• النمو والتطور يراقبان بمنحنيات ومعالم عمرية.",
      points: [
      ["1) النمو والتطور: الوزن والطول ومحيط الرأس على منحنيات نمو، ومعالم حركية ولغوية واجتماعية بعمر كل طفل، وتأخرها يستدعي تقييم سمع وبصر وغدة درقية وتدخلًا مبكرًا.", "Growth and development: Weight, length, and head circumference on growth charts, with motor, language, and social milestones by age; delay needs hearing, vision, thyroid assessment, and early intervention."],
      ["2) التغذية والرضاعة: لبن الأم أفضل غذاء للرضيع في الشهور الأولى ويحمي من العدوى، والفطام التدريجي بعد ستة أشهر بأطعمة غنية بالحديد، وسوء التغذية يضعف المناعة والنمو والمخ.", "Nutrition and breastfeeding: Breast milk is best in early months and protects against infection; gradual weaning after six months with iron-rich foods. Malnutrition weakens immunity, growth, and brain."],
      ["3) التطعيمات: تحمي من الحصبة وشلل الأطفال والدفتيريا والسعال الديكي والتهاب الكبد وغيرها بجدول عمري، وآثارها غالبًا حمى وألم موضعي بسيط، وتراجعها يعيد أوبئة قاتلة.", "Vaccination: Protects against measles, polio, diphtheria, whooping cough, hepatitis, and more by age schedule; effects are usually mild fever and local pain. Falling coverage brings back deadly epidemics."],
      ["4) الحمى عند الأطفال: أغلبها فيروسي، لكن رضيع أقل من ثلاثة أشهر أو خمول أو طفح لا يختفي بالضغط أو صعوبة تنفس أو تشنج علامات خطر تحتاج تقييمًا عاجلًا.", "Fever in children: Mostly viral, but age under three months, lethargy, non-blanching rash, breathing difficulty, or seizure are danger signs needing urgent assessment."],
      ["5) الإسهال والجفاف: فقدان الماء والأملاح أخطر مضاعفاته، وعلاماته عطش وجفاف فم وقلة بول وخمول، ومحلول معالجة الجفاف بالفم ينقذ الحياة والوريدي للحالات الشديدة.", "Diarrhea and dehydration: Water and salt loss is the danger, with thirst, dry mouth, low urine, and lethargy; oral rehydration solution saves lives, intravenous fluids for severe cases."],
      ["6) أمراض الجهاز التنفسي: التهاب القصيبات عند الرضع بصفير وصعوبة رضاعة، والخناق سعال نباحي وصرير، والالتهاب الرئوي سرعة تنفس وانكماش صدر، والأكسجين والمتابعة أساس العلاج.", "Respiratory disease: Bronchiolitis in infants gives wheeze and feeding difficulty; croup gives barking cough and stridor; pneumonia gives fast breathing and chest indrawing. Oxygen and monitoring are treatment basics."],
      ["7) الربو عند الأطفال: صفير وسعال ليلي وضيق نفس مع مجهود أو برد، ويعالج ببخاخات موسعة للشعب وكورتيزون مستنشق وقائي وتجنب الدخان والمحفزات وخطة مكتوبة للنوبات.", "Childhood asthma: Wheeze, night cough, and breathlessness with exercise or colds, treated with bronchodilator inhalers, preventive inhaled steroids, avoiding smoke and triggers, and a written attack plan."],
      ["8) حديثو الولادة: اليرقان الوليدي شائع ويحتاج متابعة مستوى البيليروبين، والخدج يحتاجون حرارة وتغذية وحماية من عدوى، وصعوبة التنفس ورفض الرضاعة والخمول علامات خطر.", "Newborns: Neonatal jaundice is common and needs bilirubin monitoring; preterm babies need warmth, feeding, and infection protection. Breathing difficulty, refusing feeds, and lethargy are danger signs."],
      ["9) التشنجات الحرارية والصرع: تشنج مع حمى عند طفل صغير غالبًا حميد قصير، ويوضع الطفل على جانبه ولا يوضع شيء بفمه، وتكرارها أو طولها أو دون حمى يحتاج تقييمًا عصبيًا.", "Febrile seizures and epilepsy: Seizure with fever in a young child is usually brief and benign; lay the child on the side and put nothing in the mouth. Recurrent, long, or afebrile seizures need neurological assessment."],
      ["10) أمراض قلب خلقية: ثقوب بين الحجرات وضيق صمامات ورباعية فالوت، تظهر بزرقة أو ضعف نمو أو التهابات صدر متكررة أو نفخة، وتشخص بالموجات فوق الصوتية وتعالج دوائيًا أو جراحيًا.", "Congenital heart disease: Holes between chambers, valve narrowing, and tetralogy of Fallot present with cyanosis, poor growth, recurrent chest infections, or murmur; diagnosed by echocardiography, treated medically or surgically."],
      ["11) طوارئ الأطفال: الاختناق بجسم غريب والابتلاع السام والحروق والإصابات، والوقاية بتأمين البيت والأدوية بعيدًا عن متناولهم، والإسعاف السريع وطلب الطوارئ ينقذ الحياة.", "Child emergencies: Foreign-body choking, poisoning, burns, and injuries; prevention is securing the home and medicines out of reach. Rapid first aid and calling emergency services save lives."],
      ["12) صحة نفسية وسلوك: فرط الحركة وتشتت الانتباه والتوحد والقلق والاكتئاب عند الأطفال حقيقية وتحتاج تقييمًا متخصصًا ودعم أسرة ومدرسة، والاكتشاف المبكر يحسن النتائج كثيرًا.", "Mental health and behavior: ADHD, autism, anxiety, and depression in children are real and need specialist assessment with family and school support; early detection greatly improves outcomes."]
      ]
    }],
    [/جراحة|طوارئ|إصابات|surgery|surgical|trauma/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي مبادئ الجراحة والطوارئ من صدمة ونزيف وبطن حاد وجروح وحروق، مع أولويات إنقاذ الحياة قبل التشخيص الكامل.`,
      examPoints: "• مجرى هواء وتنفس ودورة دموية قبل كل شيء.\n• بطن حاد مع تيبس وغياب أصوات أمعاء: جراحة عاجلة.\n• الزائدة: ألم ينتقل لليمين أسفل البطن مع حمى.\n• النزيف الخارجي: ضغط مباشر أولًا.",
      points: [
      ["1) أولويات الطوارئ: مجرى الهواء ثم التنفس ثم الدورة الدموية ثم الوعي ثم كشف الجسم كله، بترتيب إنقاذ الحياة، وعلاج الخطر فور اكتشافه قبل إكمال الفحص.", "Emergency priorities: Airway, breathing, circulation, disability, then full exposure, in life-saving order, treating each threat as found before completing examination."],
      ["2) الصدمة: نقص تروية الأنسجة بنزيف أو عدوى أو فشل قلب أو حساسية، وعلاماتها نبض سريع وضغط منخفض وجلد بارد وقلة بول واضطراب وعي، وعلاجها سببها مع سوائل ودم وأكسجين.", "Shock: Tissue underperfusion from bleeding, infection, heart failure, or allergy, with fast pulse, low pressure, cold skin, low urine, and confusion; treated by its cause plus fluids, blood, and oxygen."],
      ["3) البطن الحاد: ألم شديد مفاجئ مع تيبس عضلات البطن وغياب أصوات الأمعاء يعني ثقبًا أو التهاب بريتون غالبًا ويحتاج جراحة عاجلة، والفحص المتكرر أهم من فحص واحد.", "Acute abdomen: Sudden severe pain with rigid abdominal muscles and absent bowel sounds usually means perforation or peritonitis needing urgent surgery; repeated examination beats a single one."],
      ["4) التهاب الزائدة: ألم يبدأ حول السرة ثم ينتقل لليمين أسفل البطن مع غثيان وحمى وفقدان شهية، ويشخص سريريًا وبالموجات أو الأشعة المقطعية ويعالج باستئصالها قبل انفجارها.", "Appendicitis: Pain starting around the umbilicus moving to the right lower abdomen with nausea, fever, and appetite loss; diagnosed clinically with ultrasound or CT, treated by removal before rupture."],
      ["5) انسداد الأمعاء: قيء وانتفاخ بطن وإمساك مطلق وألم مغصي، وأسبابه التصاقات وفتق وأورام، ويعالج بصيام وأنبوب أنفي وسوائل وجراحة عند اختناق الأمعاء أو ثقبها.", "Bowel obstruction: Vomiting, distension, absolute constipation, and colicky pain from adhesions, hernia, or tumors; treated with fasting, nasogastric tube, fluids, and surgery for strangulation or perforation."],
      ["6) الفتق: بروز عضو عبر ضعف بجدار البطن أو الإربية، والفتق المختنق مؤلم لا يرجع مع قيء ويهدد موت الأمعاء فيحتاج جراحة فورية، وغير المختنق يصلح اختياريًا.", "Hernia: Organ protrusion through abdominal or groin wall weakness; strangulated hernia is painful, irreducible, with vomiting, threatening bowel death and needing immediate surgery. Non-strangulated is repaired electively."],
      ["7) الجروح والعدوى الجراحية: تنظيف الجرح وإزالة النسيج الميت والخياطة أو ترك الالتئام حسب التلوث، وخراج يحتاج فتحًا وتصريفًا، والتهاب اللفافة الناخر ألم شديد وانتشار سريع طارئ.", "Wounds and surgical infection: Clean wounds, remove dead tissue, suture or leave to heal by contamination; abscess needs incision and drainage. Necrotizing fasciitis gives severe pain and rapid spread and is an emergency."],
      ["8) الحروق: المساحة والعمق يحددان الخطورة، وحرق مجرى الهواء مع سخام حول الفم وصرير يهدد التنفس، والعلاج سوائل محسوبة وتغطية معقمة ومسكنات وتطعيم تيتانوس.", "Burns: Area and depth decide severity; airway burn with soot around the mouth and stridor threatens breathing. Treatment is calculated fluids, sterile covering, analgesia, and tetanus vaccination."],
      ["9) إصابات الرأس والصدر والبطن: نزيف داخلي قد يكون صامتًا ثم ينهار الضغط، وكسور الضلوع واسترواح الصدر يضعفان التنفس، والأشعة المقطعية والموجات السريعة توجه الجراحة أو التحفظ.", "Head, chest, and abdominal trauma: Internal bleeding may be silent then pressure collapses; rib fractures and pneumothorax impair breathing. CT and rapid ultrasound guide surgery or conservative care."],
      ["10) قبل العملية وبعدها: تقييم قلب ورئة وسكري وأدوية سيولة وصيام، وبعدها مراقبة نزيف وعدوى وجلطات وألم وحركة مبكرة وتنفس عميق لمنع مضاعفات الصدر والساقين.", "Before and after surgery: Assess heart, lungs, diabetes, blood thinners, and fasting; afterwards monitor bleeding, infection, clots, and pain, with early movement and deep breathing preventing chest and leg complications."],
      ["11) أورام جراحية وزراعة: الاستئصال بهوامش سليمة مع عقد لمفية وعلاج مساعد كيميائي أو إشعاعي حسب المرحلة، وزراعة الأعضاء تحتاج توافقًا ومثبطات مناعة مدى الحياة ومتابعة رفض وعدوى.", "Surgical oncology and transplant: Excision with clear margins and lymph nodes plus chemotherapy or radiotherapy by stage; organ transplant needs matching, lifelong immunosuppression, and rejection and infection monitoring."],
      ["12) نزيف الجهاز الهضمي: قيء دم أو براز أسود من قرحة أو دوالي مريء، وبراز دموي من قولون أو بواسير، والإنعاش والمنظار بعد الاستقرار يحددان المصدر والعلاج.", "Gastrointestinal bleeding: Vomiting blood or black stool from ulcer or esophageal varices; bloody stool from colon or hemorrhoids. Resuscitation and endoscopy after stabilization find the source and treatment."]
      ]
    }],
    [/أورام|سرطان|oncolog|cancer|tumou?r/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي نشأة الأورام وتشخيصها ومراحلها وعلاجها بالجراحة والكيميائي والإشعاعي والمناعي، مع الرعاية التلطيفية وعلامات الإنذار المبكر.`,
      examPoints: "• كتلة جديدة أو نزيف غير مفسر أو فقد وزن: فحص عاجل.\n• الخزعة تؤكد نوع الورم قبل العلاج.\n• المرحلة تحدد العلاج والمآل.\n• الكشف المبكر ينقذ الحياة في أورام كثيرة.",
      points: [
      ["1) نشأة السرطان: طفرات جينية تخرج نمو الخلية عن السيطرة فتنقسم بلا توقف وتغزو الأنسجة وتنتشر بالدم واللمف، والتدخين والفيروسات والإشعاع والسمنة عوامل خطر رئيسية.", "Cancer origin: Genetic mutations release cell growth from control, dividing endlessly, invading tissue, and spreading by blood and lymph. Smoking, viruses, radiation, and obesity are major risk factors."],
      ["2) علامات الإنذار: كتلة جديدة، نزيف غير مفسر، قرحة لا تلتئم، تغير عادة إخراج أو شامة، سعال أو بحة مستمرة، فقد وزن غير مفسر، وكلها تستدعي فحصًا سريعًا لا انتظارًا.", "Warning signs: New lump, unexplained bleeding, non-healing ulcer, changed bowel habit or mole, persistent cough or hoarseness, unexplained weight loss; all need prompt examination, not waiting."],
      ["3) التشخيص والخزعة: التصوير يحدد مكان الورم وحجمه وانتشاره، والخزعة وفحص الأنسجة يؤكدان النوع والدرجة ومستقبلات توجه العلاج، ولا يبدأ علاج سرطان دون تأكيد نسيجي غالبًا.", "Diagnosis and biopsy: Imaging locates tumor, size, and spread; biopsy and histology confirm type, grade, and receptors guiding treatment. Cancer treatment rarely starts without tissue confirmation."],
      ["4) المراحل: حجم الورم والعقد اللمفية والانتشار البعيد تحدد المرحلة من موضعي لمنتشر، وهي أهم محدد لخطة العلاج والمآل وفرص الشفاء.", "Staging: Tumor size, lymph nodes, and distant spread define stage from local to metastatic; it is the main determinant of treatment plan, prognosis, and cure chances."],
      ["5) الجراحة: استئصال الورم بهوامش سليمة والعقد المصابة علاج شافٍ للأورام الموضعية، وقد تكون تلطيفية لتخفيف انسداد أو نزيف في المنتشرة.", "Surgery: Removing tumor with clear margins and involved nodes cures local tumors; it may be palliative to relieve obstruction or bleeding in metastatic disease."],
      ["6) العلاج الكيميائي: أدوية تقتل الخلايا سريعة الانقسام فتصيب السرطان ونخاع العظم والشعر والأمعاء، فتسبب نقص مناعة وغثيانًا وتساقط شعر، وتستخدم مساعدة أو رئيسية حسب النوع.", "Chemotherapy: Drugs kill fast-dividing cells, hitting cancer plus marrow, hair, and gut, causing immune suppression, nausea, and hair loss; used as adjuvant or main treatment by type."],
      ["7) العلاج الإشعاعي: أشعة مركزة تدمر حمض الورم النووي موضعيًا قبل الجراحة لتصغيره أو بعدها لمنع رجوعه أو تلطيفيًا للألم والنزيف، وآثاره على الجلد والأنسجة المجاورة.", "Radiotherapy: Focused radiation destroys tumor DNA locally, before surgery to shrink it, after to prevent recurrence, or palliatively for pain and bleeding; effects fall on skin and nearby tissue."],
      ["8) العلاج الموجه والمناعي: أدوية تستهدف طفرة أو مستقبلًا بالورم، أو تحرر مناعة الجسم لمهاجمته، وحققت شفاءات طويلة في أورام كانت قاتلة مع آثار مناعية ذاتية تحتاج متابعة.", "Targeted and immune therapy: Drugs target a tumor mutation or receptor, or release body immunity to attack it, achieving long remissions in formerly fatal cancers, with autoimmune effects needing monitoring."],
      ["9) أورام شائعة: الثدي والرئة والقولون والبروستاتا وعنق الرحم والكبد، والكشف المبكر بالماموجرام ومسحة عنق الرحم ومنظار القولون يرفع الشفاء جذريًا.", "Common cancers: Breast, lung, colon, prostate, cervix, and liver; early detection by mammography, Pap smear, and colonoscopy radically raises cure."],
      ["10) طوارئ الأورام: ضغط الحبل الشوكي يهدد بشلل، وارتفاع كالسيوم الدم يضطرب الوعي والقلب، وانسداد مجرى هواء أو أمعاء، ونقص مناعة مع حمى بعد كيميائي، وكلها طوارئ فورية.", "Oncology emergencies: Spinal cord compression threatens paralysis; high blood calcium disturbs consciousness and heart; airway or bowel obstruction; neutropenic fever after chemotherapy. All are immediate emergencies."],
      ["11) الرعاية التلطيفية: تخفيف الألم والغثيان وضيق النفس والقلق وتحسين جودة الحياة في أي مرحلة، وليست تركًا للمريض، وتشمل دعمًا نفسيًا واجتماعيًا وروحيًا للأسرة.", "Palliative care: Relieving pain, nausea, breathlessness, and anxiety and improving quality of life at any stage; it is not abandoning the patient and includes psychological, social, and spiritual family support."],
      ["12) الوقاية: ترك التدخين، وزن صحي وحركة، تطعيم فيروس الورم الحليمي والكبد ب، حماية من الشمس، وتقليل الكحول واللحوم المصنعة، وهي تمنع نسبة كبيرة من السرطانات.", "Prevention: No smoking, healthy weight and activity, HPV and hepatitis B vaccination, sun protection, less alcohol and processed meat; these prevent a large share of cancers."]
      ]
    }],
    [/روماتيزم|مفاصل|rheumat|arthritis|joint/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي أمراض المفاصل والمناعة الذاتية من روماتويد وذئبة ونقرس وخشونة، مع التفرقة بين الالتهابي والميكانيكي وعلامات الخطر.`,
      examPoints: "• تيبس صباحي طويل: التهاب؛ قصير: خشونة.\n• مفصل ساخن متورم واحد: استبعد عدوى فورًا.\n• النقرس: إبهام قدم مؤلم فجأة.\n• الذئبة تصيب الجلد والمفاصل والكلى والدم.",
      points: [
      ["1) التفرقة الأساسية: الألم الالتهابي تيبس صباحي طويل يتحسن بالحركة ويوقظ ليلًا، والميكانيكي من الخشونة يزيد بالمجهود ويتحسن بالراحة وتيبسه قصير.", "Key distinction: Inflammatory pain has long morning stiffness improving with movement and waking at night; mechanical osteoarthritis pain worsens with effort, improves with rest, and stiffness is brief."],
      ["2) التهاب المفاصل الروماتويدي: مناعة ذاتية تصيب المفاصل الصغيرة بتناظر مع تيبس صباحي وتورم، وتدمر المفصل إن تأخر العلاج، فالأدوية المعدلة للمرض مبكرًا تحفظ المفصل.", "Rheumatoid arthritis: Autoimmune symmetric small-joint inflammation with morning stiffness and swelling, destroying joints if treatment delays; early disease-modifying drugs preserve joints."],
      ["3) الذئبة الحمراء: مناعة ذاتية تصيب الجلد بطفح فراشة والمفاصل والكلى والدم والرئة والقلب، وتشخص بأجسام مضادة وفحص بول ووظائف كلى، وتعالج بمثبطات مناعة حسب العضو المصاب.", "Lupus: Autoimmune disease affecting skin with butterfly rash, joints, kidneys, blood, lungs, and heart; diagnosed by antibodies, urine, and kidney function, treated with immunosuppression by organ involved."],
      ["4) النقرس: ترسب بلورات حمض اليوريك يسبب ألمًا مفاجئًا شديدًا بإبهام القدم غالبًا مع احمرار وتورم، ويعالج النوبة بمضادات التهاب وكولشيسين، ويمنع تكرارها خفض اليوريك ونمط الحياة.", "Gout: Uric acid crystals cause sudden severe pain, often big toe, with redness and swelling; attacks treated with anti-inflammatory drugs and colchicine, recurrence prevented by lowering urate and lifestyle."],
      ["5) خشونة المفاصل: تآكل غضروف الركبة والورك واليدين مع العمر والوزن والإصابات، ألم بالمجهود وطقطقة وتيبس قصير، وتعالج بإنقاص الوزن وعلاج طبيعي ومسكنات واستبدال مفصل للحالات المتقدمة.", "Osteoarthritis: Cartilage wear of knee, hip, and hands with age, weight, and injury; pain on effort, crepitus, brief stiffness. Treated with weight loss, physiotherapy, analgesics, and joint replacement when advanced."],
      ["6) التهاب مفصل إنتاني: مفصل واحد ساخن متورم مؤلم مع حمى وعدم قدرة على تحريكه، وهو طارئ يدمر المفصل ويحتاج سحب سائل ومضادًا وريديًا وتصريفًا دون تأخير.", "Septic arthritis: One hot swollen painful joint with fever and inability to move it; an emergency destroying the joint, needing fluid aspiration, intravenous antibiotics, and drainage without delay."],
      ["7) التهاب الفقرات والصدفية المفصلية: ألم ظهر التهابي يتحسن بالحركة ويوقظ آخر الليل عند شاب، أو التهاب مفاصل مع صدفية جلد وأظافر، والعلاج الطبيعي والأدوية المناعية تمنع التيبس والتشوه.", "Spondylitis and psoriatic arthritis: Inflammatory back pain improving with movement and waking late at night in a young person, or arthritis with skin and nail psoriasis; physiotherapy and immune drugs prevent stiffness and deformity."],
      ["8) هشاشة العظام والكسور: نقص كثافة العظم بعد انقطاع الطمث ومع الكورتيزون، وكسر الورك والفقرات من إصابة بسيطة، والوقاية كالسيوم وفيتامين د وحركة وترك تدخين وأدوية بناء عظم.", "Osteoporosis and fractures: Low bone density after menopause and with steroids; hip and spine fractures from minor injury. Prevention is calcium, vitamin D, exercise, no smoking, and bone-building drugs."],
      ["9) ألم العضلات الليفي: ألم منتشر وتعب واضطراب نوم دون التهاب أو تلف مفصل، ويعالج بنوم ورياضة تدريجية وعلاج نفسي وأدوية ألم أعصاب مختارة، لا بمضادات التهاب وحدها.", "Fibromyalgia: Widespread pain, fatigue, and sleep disturbance without inflammation or joint damage; treated with sleep, graded exercise, psychological therapy, and selected nerve-pain drugs, not anti-inflammatory drugs alone."],
      ["10) التهاب الأوعية: مناعة تهاجم جدران الأوعية فتسبب طفحًا ونزيفًا وألم مفاصل وضرر كلى ورئة وأعصاب حسب حجم الوعاء، وتشخص بخزعة وأجسام مضادة وتعالج بمثبطات مناعة قوية.", "Vasculitis: Immune attack on vessel walls causing rash, bleeding, joint pain, and kidney, lung, and nerve damage by vessel size; diagnosed by biopsy and antibodies, treated with strong immunosuppression."],
      ["11) فحوصات الروماتيزم: سرعة ترسيب وبروتين سي التفاعلي للالتهاب، وعامل روماتويدي وأجسام مضادة، وحمض يوريك، وأشعة وموجات على المفصل، وسحب سائل المفصل عند الشك بعدوى أو نقرس.", "Rheumatology tests: ESR and CRP for inflammation, rheumatoid factor and antibodies, uric acid, joint X-ray and ultrasound, and joint fluid aspiration when infection or gout is suspected."],
      ["12) أدوية ومتابعة: مضادات الالتهاب تخفف الألم وتضر المعدة والكلى والقلب، والكورتيزون سريع لكن آثاره كثيرة، ومثبطات المناعة تحتاج تحاليل دم وكبد ووقاية من عدوى وتطعيمات.", "Drugs and monitoring: Anti-inflammatory drugs ease pain but harm stomach, kidneys, and heart; steroids act fast with many effects; immunosuppressants need blood and liver tests, infection prevention, and vaccination."]
      ]
    }],
    [/مسنين|geriatr|elderly/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي طب المسنين من وهن وسقوط وخرف وتعدد أدوية وأمراض مزمنة، مع تقييم شامل للوظيفة والاستقلالية وجودة الحياة.`,
      examPoints: "• السقوط عند مسن علامة مرض لا حادث بسيط.\n• راجع أدوية المسن: كثير منها يسبب دوخة وسقوطًا.\n• الهذيان الحاد سبب عضوي حتى يثبت العكس.\n• قيم الوظيفة والاستقلالية لا المرض فقط.",
      points: [
      ["1) التقييم الشامل: أمراض مزمنة وأدوية ووظيفة يومية وذاكرة ومزاج وتغذية وبصر وسمع ودعم اجتماعي، لأن علاج المسن الناجح يقاس باستقلاليته وجودة حياته.", "Comprehensive assessment: Chronic diseases, drugs, daily function, memory, mood, nutrition, vision, hearing, and social support, because successful elderly care is measured by independence and quality of life."],
      ["2) الوهن والسقوط: ضعف عضلات وبطء مشي وفقد وزن يزيد السقوط والكسور ودخول المستشفى، والوقاية بتمرين قوة وتوازن وبروتين كافٍ وفيتامين د وتأمين البيت ومراجعة أدوية.", "Frailty and falls: Muscle weakness, slow walking, and weight loss raise falls, fractures, and hospitalization; prevention is strength and balance exercise, enough protein, vitamin D, home safety, and drug review."],
      ["3) تعدد الأدوية: أدوية كثيرة تتفاعل وتسبب دوخة وسقوطًا ونزيفًا واضطراب كلى، ومراجعة كل دواء وضرورته وجرعته بوظائف الكلى وإيقاف غير الضروري جزء أساسي من العلاج.", "Polypharmacy: Many drugs interact causing dizziness, falls, bleeding, and kidney disturbance; reviewing each drug, its need, and dose by kidney function, and stopping unnecessary ones, is essential treatment."],
      ["4) الخرف: تدهور ذاكرة وإدراك تدريجي يعيق الحياة اليومية، ألزهايمر أشيعه، ويحتاج استبعاد قصور درقية ونقص ب12 واكتئاب، ودعم أسرة وبيئة آمنة وأدوية مختارة.", "Dementia: Gradual memory and cognition decline impairing daily life, Alzheimer commonest; exclude thyroid failure, B12 deficiency, and depression. Needs family support, safe environment, and selected drugs."],
      ["5) الهذيان: اضطراب وعي حاد متقلب عند مسن بسبب عدوى أو جفاف أو دواء أو ألم، وهو طارئ يعالج سببه، وكثيرًا ما يكون العرض الوحيد لالتهاب بول أو صدر.", "Delirium: Acute fluctuating consciousness in an elderly person from infection, dehydration, drugs, or pain; an emergency treated by its cause, often the only sign of urine or chest infection."],
      ["6) سلس البول والإمساك: أسباب متعددة من أدوية وبروستاتا وضعف عضلات حوض وقلة حركة، ويعالجان بعلاج السبب وتدريب مثانة وألياف وسوائل وحركة، لا بقسطرة دائمة إلا لضرورة.", "Incontinence and constipation: Multiple causes including drugs, prostate, weak pelvic muscles, and immobility; treated by cause, bladder training, fiber, fluids, and movement, not permanent catheter unless necessary."],
      ["7) أمراض مزمنة متعددة: قلب وسكري وضغط وكلى ومفاصل معًا، وأهداف العلاج توازن بين ضبط الأرقام وتجنب هبوط سكر وضغط وسقوط، فالأقل قد يكون أفضل عند الوهن.", "Multiple chronic diseases: Heart, diabetes, pressure, kidney, and joint disease together; treatment goals balance controlling numbers against avoiding low sugar, low pressure, and falls. Less may be better in frailty."],
      ["8) التغذية وسوءها: فقد شهية وأسنان سيئة واكتئاب ووحدة تسبب نقص وزن وبروتين وفيتامينات، ويقيم الوزن والشهية والبلع، ويعالج بأسبابها ومكملات ووجبات صغيرة غنية.", "Nutrition and malnutrition: Poor appetite, bad teeth, depression, and loneliness cause weight, protein, and vitamin loss; assess weight, appetite, and swallowing, treat causes with supplements and small rich meals."],
      ["9) كسور الورك وهشاشة العظام: سقوط بسيط يكسر وركًا هشًا ويهدد الاستقلال والحياة، والجراحة المبكرة والتأهيل والحركة السريعة وعلاج الهشاشة تمنع مضاعفات الرقاد.", "Hip fracture and osteoporosis: A minor fall breaks a fragile hip threatening independence and life; early surgery, rehabilitation, rapid mobilization, and osteoporosis treatment prevent bed-rest complications."],
      ["10) الاكتئاب والوحدة: فقد شريك وأمراض مزمنة وعزلة تسبب اكتئابًا يقلد الخرف بضعف تركيز وذاكرة، ويعالج بدعم اجتماعي ونشاط وعلاج نفسي ودوائي عند الحاجة.", "Depression and loneliness: Partner loss, chronic disease, and isolation cause depression mimicking dementia with poor concentration and memory; treated with social support, activity, psychotherapy, and drugs when needed."],
      ["11) نهاية الحياة والرعاية التلطيفية: تخفيف ألم وضيق نفس وقلق واحترام رغبات المريض المسبقة في الإنعاش والعناية المركزة، ودعم الأسرة قبل الوفاة وبعدها.", "End of life and palliative care: Relieve pain, breathlessness, and anxiety and respect advance wishes on resuscitation and intensive care, supporting family before and after death."],
      ["12) الوقاية عند المسن: تطعيم إنفلونزا والتهاب رئوي وحزام ناري، وفحص بصر وسمع وضغط وسكري، وترك تدخين وحركة يومية، وهي تحفظ الاستقلال سنوات.", "Prevention in old age: Influenza, pneumonia, and shingles vaccination, vision, hearing, pressure, and sugar checks, no smoking, and daily movement preserve independence for years."]
      ]
    }],
    [/عضلات و عظام|عضلي هيكلي|musculoskeletal|orthoped/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي العظام والمفاصل والعضلات من كسور وخشونة وآلام ظهر وإصابات رياضية، مع علامات الخطر العصبية والوعائية.`,
      examPoints: "• ألم ظهر مع ضعف ساق أو احتباس بول: طارئ.\n• كسر مفتوح: تغطية معقمة ومضاد وجراحة عاجلة.\n• مفصل مخلوع: رد سريع بعد أشعة وتسكين.\n• ألم عظم ليلي وفقد وزن: استبعد ورمًا.",
      points: [
      ["1) تركيب الجهاز: عظام تدعم وتحمي وتخزن كالسيوم وتنتج دمًا بنخاعها، وغضروف يمتص الصدمات بالمفاصل، وعضلات وأوتار وأربطة تحرك وتثبت، وأعصاب وأوعية تغذي الكل.", "System structure: Bones support, protect, store calcium, and make blood in marrow; cartilage absorbs joint shock; muscles, tendons, and ligaments move and stabilize; nerves and vessels supply all."],
      ["2) الكسور: ألم وتورم وتشوه وعدم قدرة على الاستخدام، وتقيم الدورة والإحساس والحركة أسفل الكسر، وتعالج برد وتثبيت بجبيرة أو جراحة ومسكنات وحركة مبكرة للمفاصل المجاورة.", "Fractures: Pain, swelling, deformity, and inability to use; assess circulation, sensation, and movement below the fracture. Treated by reduction and splint or surgery, analgesia, and early neighboring-joint movement."],
      ["3) كسر مفتوح ومتلازمة الحيز: عظم ظاهر من جرح يحتاج تغطية معقمة ومضادًا وجراحة عاجلة، وألم شديد يزيد بمد العضلة مع تورم مشدود يعني ضغط حيز يهدد العضلة ويحتاج فتحًا فوريًا.", "Open fracture and compartment syndrome: Bone showing through a wound needs sterile cover, antibiotics, and urgent surgery; severe pain on muscle stretch with tense swelling means compartment pressure threatening muscle, needing immediate release."],
      ["4) خلع المفصل: خروج عظم من مكانه بألم وتشوه وعدم حركة، ويرد سريعًا بعد أشعة وتسكين أو تخدير ثم يثبت ويؤهل، وخلع الورك طارئ لخطر موت رأس الفخذ.", "Joint dislocation: Bone out of place with pain, deformity, and no movement; reduced promptly after X-ray and analgesia or sedation, then immobilized and rehabilitated. Hip dislocation is an emergency risking femoral head death."],
      ["5) ألم الظهر: أغلبه عضلي ميكانيكي يتحسن بحركة ومسكنات وعلاج طبيعي، وعلامات الخطر ضعف ساق أو تنميل منطقة السرج أو احتباس بول أو حمى أو فقد وزن وتحتاج أشعة عاجلة.", "Back pain: Mostly muscular mechanical, improving with movement, analgesics, and physiotherapy. Danger signs are leg weakness, saddle numbness, urine retention, fever, or weight loss, needing urgent imaging."],
      ["6) انزلاق غضروفي وعرق النسا: ضغط قرص فقري على جذر عصب يسبب ألمًا يمتد بالساق وتنميلًا وضعفًا، ويتحسن غالبًا تحفظيًا، والجراحة لضعف متقدم أو احتباس بول أو ألم مستعصٍ.", "Disc prolapse and sciatica: Disc pressure on a nerve root causes leg pain, numbness, and weakness, usually improving conservatively; surgery for progressive weakness, urine retention, or intractable pain."],
      ["7) خشونة والتهاب مفاصل: الخشونة تآكل غضروف بألم مجهود، والالتهابي المناعي تيبس صباحي طويل وتورم، والإنتاني مفصل ساخن واحد طارئ، والتفرقة توجه العلاج جذريًا.", "Osteoarthritis and arthritis: Osteoarthritis is cartilage wear with effort pain; immune inflammatory gives long morning stiffness and swelling; septic is one hot joint emergency. Distinction directs treatment radically."],
      ["8) إصابات رياضية: التواء أربطة وتمزق عضلات وغضروف هلالي بالركبة ووتر أخيل، وتعالج براحة وثلج ورفع وضغط ثم تأهيل تدريجي، والتمزق الكامل أو عدم ثبات المفصل قد يحتاج جراحة.", "Sports injuries: Ligament sprains, muscle tears, knee meniscus, and Achilles tendon; treated with rest, ice, elevation, compression, then graded rehabilitation. Complete tears or joint instability may need surgery."],
      ["9) هشاشة العظام: نقص كثافة يجعل كسر الورك والفقرات والمعصم من سقوط بسيط، وتقاس بكثافة العظم وتعالج بكالسيوم وفيتامين د وحركة وأدوية بناء أو منع تكسير.", "Osteoporosis: Low density makes hip, spine, and wrist fracture from minor falls; measured by bone density, treated with calcium, vitamin D, exercise, and bone-building or anti-breakdown drugs."],
      ["10) عدوى العظام والمفاصل: التهاب عظم بكتيري بألم وحمى قد يصبح مزمنًا بناسور، والتهاب مفصل إنتاني يدمر الغضروف سريعًا، وكلاهما يحتاج مضادات طويلة وتصريفًا جراحيًا غالبًا.", "Bone and joint infection: Bacterial osteomyelitis with pain and fever may become chronic with sinus; septic arthritis rapidly destroys cartilage. Both need long antibiotics and usually surgical drainage."],
      ["11) أورام العظام: ألم عظم ليلي مستمر وكتلة وفقد وزن عند شاب أو مسن علامات إنذار، وتشخص بأشعة ورنين وخزعة قبل أي جراحة، وعلاجها جراحة وكيميائي حسب النوع.", "Bone tumors: Persistent night bone pain, lump, and weight loss in young or old are warning signs; diagnosed by X-ray, MRI, and biopsy before any surgery, treated by surgery and chemotherapy by type."],
      ["12) التأهيل والوقاية: حركة مبكرة وعلاج طبيعي يقوي العضلات ويعيد المفصل، ووزن صحي وحذاء مناسب وتدريب صحيح يمنع إصابات وخشونة، والرقاد الطويل يضعف العظم والعضلة والرئة.", "Rehabilitation and prevention: Early movement and physiotherapy strengthen muscles and restore joints; healthy weight, proper shoes, and correct training prevent injury and osteoarthritis. Long bed rest weakens bone, muscle, and lungs."]
      ]
    }],
    [/قلب|أوعية|cardio/i, {
      summary: `قسم ${title} من كتاب ${book.title} يركز على وظيفة القلب كمضخة، والدورة القلبية، وتنظيم ضغط الدم وحجم الدم الذي يضخه القلب في الدقيقة. أهم المفاهيم هي حجم الضربة، ومعدل ضربات القلب، والمقاومة الطرفية، ودور الجهاز العصبي الذاتي والهرمونات في ضبط الضغط. فهم العلاقة بين الحمل القبلي والحمل البعدي وقوة الانقباض يساعد على تفسير فشل القلب وارتفاع ضغط الدم والصدمة.`,
      examPoints: "• الناتج القلبي = حجم الضربة × معدل ضربات القلب.\n• ضغط الدم = الناتج القلبي × المقاومة الطرفية الكلية.\n• زيادة الحمل القبلي تزيد حجم الضربة حتى حد معين (قانون فرانك-ستارلينج).\n• تنشيط الجهاز السمبثاوي يزيد المعدل وقوة الانقباض ويضيق الأوعية."
    }],
    [/تنفسي|رئة|respir|pulm/i, {
      summary: `قسم ${title} من كتاب ${book.title} يشرح التهوية الرئوية وتبادل الغازات بين الحويصلات والدم، ودور السطح الفعال للتبادل وسمك الغشاء التنفسي. يشمل تنظيم التنفس بواسطة مراكز المخ والمستقبلات الكيميائية الحساسة لثاني أكسيد الكربون والأكسجين وحموضة الدم، وأسباب نقص الأكسجين وارتفاع ثاني أكسيد الكربون.`,
      examPoints: "• أهم محفز للتنفس هو ارتفاع ثاني أكسيد الكربون.\n• التبادل الغازي يعتمد على فرق الضغط الجزئي ومساحة السطح.\n• عدم تطابق التهوية مع التروية سبب شائع لنقص الأكسجين.\n• السعة الحيوية وحجم الزفير القسري مهمان في تقييم وظائف الرئة."
    }],
    [/كلى|مسالك|renal|kidney/i, {
      summary: `قسم ${title} من كتاب ${book.title} يتناول ترشيح الدم في الكبيبات، وإعادة امتصاص الماء والأملاح في الأنابيب الكلوية، وإفراز الفضلات. ينظم هذا القسم توازن السوائل والأملاح وحموضة الدم وضغط الدم عن طريق نظام الرينين-أنجيوتنسين-ألدوستيرون والهرمون المضاد لإدرار البول.`,
      examPoints: "• معدل الترشيح الكبيبي أهم مؤشر لوظيفة الكلى.\n• الألدوستيرون يزيد إعادة امتصاص الصوديوم والماء.\n• الهرمون المضاد لإدرار البول يركز البول عند نقص الماء.\n• الكرياتينين واليوريا يرتفعان عند تدهور وظيفة الكلى."
    }],
    [/هضمي|كبد|gastro|hepat/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي هضم الطعام وامتصاص العناصر الغذائية وحركة الجهاز الهضمي وإفرازاته، ووظائف الكبد في الأيض وإزالة السموم وإنتاج العصارة الصفراوية وبروتينات البلازما. يشمل أسباب اليرقان والتهاب الكبد وتليفه ومضاعفاته مثل الاستسقاء ونزيف الدوالي.`,
      examPoints: "• الكبد يصنع الألبومين وعوامل التجلط.\n• اليرقان ينتج عن زيادة البيليروبين.\n• ارتفاع ضغط الوريد البابي يسبب الاستسقاء ودوالي المريء.\n• إنزيمات الكبد ترتفع عند إصابة خلاياه."
    }],
    [/غدد|سكري|هرمون|endocrin|diabet/i, {
      summary: `قسم ${title} من كتاب ${book.title} يشرح عمل الهرمونات وتنظيمها بالتغذية الراجعة، ودور الغدة النخامية والدرقية والكظرية والبنكرياس. يركز على تنظيم سكر الدم بالأنسولين والجلوكاجون، وأسباب وأعراض ومضاعفات مرض السكري واضطرابات الغدة الدرقية.`,
      examPoints: "• الأنسولين يخفض سكر الدم ويدخل الجلوكوز إلى الخلايا.\n• نقص الأنسولين الشديد قد يسبب الحماض الكيتوني.\n• زيادة هرمون الغدة الدرقية تسبب فقدان الوزن وخفقان القلب.\n• معظم الهرمونات تنظم بالتغذية الراجعة السلبية."
    }],
    [/عصبي|مخ|أعصاب|neuro/i, {
      summary: `قسم ${title} من كتاب ${book.title} يتناول تركيب الجهاز العصبي ووظائفه، ونقل الإشارات العصبية، والإحساس والحركة والذاكرة والوعي. يشمل أسباب السكتة الدماغية والصرع والتهاب السحايا والأمراض التنكسية، وأهمية تحديد مكان الإصابة من الأعراض والفحص العصبي.`,
      examPoints: "• تحديد مكان الإصابة العصبية يبدأ من نوع الضعف وتوزيعه.\n• السكتة الإقفارية أكثر شيوعًا من النزفية.\n• التهاب السحايا قد يظهر بحمى وتيبس الرقبة.\n• الناقلات العصبية تنقل الإشارة عبر المشبك العصبي."
    }],
    [/دم|مناعة|أورام|hemat|immun/i, {
      summary: `قسم ${title} من كتاب ${book.title} يشرح مكونات الدم وتكوين خلاياه، ووظائف كريات الدم الحمراء والبيضاء والصفائح، وآليات المناعة الفطرية والمكتسبة والتجلط. يشمل أسباب فقر الدم واضطرابات النزيف والأورام الدموية وأمراض المناعة الذاتية.`,
      examPoints: "• فقر الدم يصنف حسب حجم الكرية وسبب النقص.\n• نقص الحديد سبب شائع لفقر الدم صغير الكريات.\n• الصفائح وعوامل التجلط توقف النزيف.\n• الأجسام المضادة جزء من المناعة المكتسبة."
    }],
    [/معدية|عدوى|ميكروب|infect/i, {
      summary: `قسم ${title} من كتاب ${book.title} يغطي الميكروبات المسببة للأمراض وطرق انتقالها واستجابة الجسم لها، وأهم العدوى البكتيرية والفيروسية والفطرية. يركز على التشخيص بالمزارع والفحوصات، والعلاج بالمضادات المناسبة، والوقاية بالتطعيم ومكافحة العدوى.`,
      examPoints: "• اختيار المضاد الحيوي يعتمد على الميكروب المحتمل وحساسيته.\n• المزرعة قبل المضاد الحيوي عند الإمكان.\n• التطعيم يمنع كثيرًا من العدوى الخطيرة.\n• الإنتان حالة طارئة تحتاج علاجًا سريعًا."
    }],
    [/تشريح|anatomy/i, {
      summary: `قسم ${title} من كتاب ${book.title} يصف تركيب أعضاء الجسم وعلاقاتها التشريحية ببعضها، مع التركيز على الأعصاب والأوعية الدموية المغذية لكل منطقة. فهم العلاقات التشريحية أساسي للفحص السريري والجراحة وتفسير الأشعة وتحديد مكان الألم والإصابة.`,
      examPoints: "• العلاقات التشريحية أهم من حفظ الأسماء منفصلة.\n• معرفة التغذية العصبية والدموية تساعد في تفسير الأعراض.\n• المعالم السطحية تساعد في الفحص والإجراءات.\n• التشريح يفسر انتشار العدوى والأورام بين المناطق."
    }],
    [/أدوية|فارماكولوجي|pharmacology/i, {
      summary: `قسم ${title} من كتاب ${book.title} يشرح كيف تعمل الأدوية في الجسم وكيف يتعامل الجسم معها من امتصاص وتوزيع وأيض وإخراج. يشمل مستقبلات الأدوية والجرعة والاستجابة والآثار الجانبية والتداخلات الدوائية، واختيار الدواء المناسب حسب حالة المريض.`,
      examPoints: "• نصف العمر يحدد تكرار الجرعة ووقت الوصول للثبات.\n• وظائف الكلى والكبد تؤثر في جرعات كثير من الأدوية.\n• الآثار الجانبية قد تنتج عن نفس آلية عمل الدواء.\n• التداخلات الدوائية سبب مهم للمضاعفات."
    }],
    [/باثولوجي|pathology|التهاب|أورام/i, {
      summary: `قسم ${title} من كتاب ${book.title} يتناول أسباب المرض وآليات حدوثه وتغيرات الأنسجة والخلايا المصاحبة له. يشمل إصابة الخلية والالتهاب والإصلاح واضطرابات الدورة الدموية والأورام، ويربط بين الشكل المجهري والأعراض السريرية.`,
      examPoints: "• الالتهاب الحاد يتميز بالاحمرار والحرارة والتورم والألم.\n• الورم الخبيث يغزو الأنسجة وقد ينتشر بعيدًا.\n• نقص التروية سبب شائع لموت الخلايا.\n• الخزعة تؤكد تشخيص كثير من الأورام."
    }]
  ];

  const expansions = [
    [/قلب|أوعية|cardio/i, `

شرح شامل لنقاط القسم:
1) عضلة القلب والدورة القلبية: ينقبض الأذينان أولًا ثم البطينان، وتفتح الصمامات وتغلق حسب فرق الضغط بين الحجرات والأوعية الكبيرة. الصمامان الأذينيان البطينيان يمنعان رجوع الدم للأذينين، والصمامان الأبهري والرئوي يمنعان رجوعه للبطينين. أصوات القلب تنتج عن غلق الصمامات، وأي نفخة تعني غالبًا اضطرابًا في تدفق الدم عبر صمام ضيق أو مرتجع.
2) الناتج القلبي وحجم الضربة: حجم الضربة هو الفرق بين حجم البطين في نهاية الانبساط وحجمه في نهاية الانقباض. يزداد بزيادة الحمل القبلي وقوة الانقباض، ويقل بزيادة الحمل البعدي الشديد. معدل ضربات القلب يتحكم فيه الجهاز العصبي الذاتي: السمبثاوي يسرع ويقوي، والباراسمبثاوي عبر العصب الحائر يبطئ.
3) ضغط الدم وتنظيمه: يعتمد على الناتج القلبي والمقاومة الطرفية. على المدى القصير تنظم مستقبلات الضغط في الشريان السباتي والأبهري الضغط لحظة بلحظة، وعلى المدى الطويل تتحكم الكلى في حجم السوائل ونظام الرينين-أنجيوتنسين-ألدوستيرون. ارتفاع الضغط المزمن يجهد القلب ويضر المخ والكلى والعين.
4) الدورة التاجية وإقفار القلب: عضلة القلب تتغذى من الشرايين التاجية، وأغلب تدفقها يحدث أثناء الانبساط. ضيق هذه الشرايين يسبب ذبحة عند المجهود، وانسدادها المفاجئ بجلطة يسبب احتشاءً يموت فيه جزء من العضلة ما لم يعاد فتح الشريان بسرعة. الألم النموذجي ضاغط خلف عظمة القص وينتشر للذراع أو الفك مع عرق وغثيان.
5) فشل القلب: عندما يعجز القلب عن ضخ ما يكفي الجسم تتراكم السوائل في الرئة مسببة ضيق نفس وخرخرة، وفي الجسم مسببة تورم الساقين واحتقان الكبد. العلاج يقوم على تقليل الحمل والسوائل بمدرات البول، وتخفيف عمل القلب بأدوية مثل حاصرات بيتا ومثبطات الإنزيم المحول، وعلاج السبب الأصلي.
6) اضطرابات النظم: تنشأ من خلل في توليد النبضة أو توصيلها. الرجفان الأذيني يسبب نبضًا غير منتظم وخطر جلطات، والتسرع البطيني والرجفان البطيني خطيران وقد يسببان توقف القلب. رسم القلب هو الفحص الأساسي للتشخيص.`],
    [/تنفسي|رئة|respir|pulm/i, `

شرح شامل لنقاط القسم:
1) التهوية وميكانيكا التنفس: الشهيق عملية نشطة بانقباض الحجاب الحاجز والعضلات بين الضلوع فيتسع الصدر ويدخل الهواء، والزفير في الراحة عملية سلبية بارتخاء العضلات وارتداد الرئة. مطاوعة الرئة تعني سهولة تمددها، ومقاومة الشعب تزيد عند تضيقها كما في الربو.
2) تبادل الغازات: ينتقل الأكسجين من الحويصلات إلى الدم وثاني أكسيد الكربون بالعكس حسب فرق الضغط الجزئي، ويتأثر بمساحة السطح وسمك الغشاء وزمن مرور الدم. معظم الأكسجين يحمل مرتبطًا بالهيموجلوبين، ومعظم ثاني أكسيد الكربون يحمل على صورة بيكربونات.
3) تنظيم التنفس: مراكز التنفس في جذع المخ تستجيب أساسًا لثاني أكسيد الكربون وحموضة الدم، وبدرجة أقل لنقص الأكسجين الشديد عبر المستقبلات الطرفية في الشريان السباتي. لذلك ارتفاع ثاني أكسيد الكربون هو المحفز الأقوى لزيادة التهوية.
4) عدم تطابق التهوية والتروية: إذا وصل الدم لحويصلات لا تهوى جيدًا يخرج غير مؤكسج، وهو أشيع سبب لنقص الأكسجين في أمراض الرئة. الانصمام الرئوي يعكس المشكلة: حويصلات مهواة لا يصلها دم كافٍ.
5) الأمراض الانسدادية والتقييدية: الربو والانسداد الرئوي المزمن يضيقان الشعب فيصعب الزفير وينخفض حجم الزفير القسري. الأمراض التقييدية كالتليف تقلل حجم الرئة الكلي ومطاوعتها. قياس وظائف الرئة يفرق بين النوعين.
6) العدوى والالتهاب: الالتهاب الرئوي يملأ الحويصلات بالإفرازات فيعيق التبادل ويسبب حمى وسعالًا وبلغمًا. السل عدوى مزمنة تسبب سعالًا طويلًا ونقص وزن وتعرقًا ليليًا. العلاج يجمع المضاد المناسب والأكسجين والدعم.`],
    [/كلى|مسالك|renal|kidney/i, `

شرح شامل لنقاط القسم:
1) الترشيح الكبيبي: ترشح الكبيبة بلازما الدم عبر غشاء دقيق يسمح بالماء والأملاح والفضلات الصغيرة ويمنع الخلايا ومعظم البروتين. معدل الترشيح يعتمد على ضغط الدم داخل الكبيبة وسلامة الغشاء، وهو أهم مؤشر لوظيفة الكلى ويقدر من الكرياتينين.
2) الأنابيب الكلوية: يعاد امتصاص معظم الماء والصوديوم والجلوكوز والأحماض الأمينية في الأنبوبة القريبة، وتركز عروة هنلي البول، وينظم الأنبوب البعيد والقناة الجامعة الصوديوم والبوتاسيوم والماء بتأثير الألدوستيرون والهرمون المضاد لإدرار البول.
3) توازن السوائل والأملاح: الكلى تحافظ على حجم سوائل الجسم وتركيز الصوديوم والبوتاسيوم والكالسيوم والفوسفات. ارتفاع البوتاسيوم أخطر الاضطرابات لأنه يؤثر في نظم القلب، واضطراب الصوديوم يؤثر أساسًا في المخ والوعي.
4) توازن الحمض والقاعدة: تخرج الكلى أيونات الهيدروجين وتعيد امتصاص البيكربونات، فتعوض اضطرابات الحموضة ببطء لكن بفاعلية. في الفشل الكلوي تتراكم الأحماض ويحدث حماض أيضي.
5) ضغط الدم والهرمونات: تفرز الكلى الرينين عند نقص التروية فينشط نظام الأنجيوتنسين والألدوستيرون رافعًا الضغط ومحتفظًا بالصوديوم. كما تنتج الإريثروبويتين المحفز لصنع كريات الدم الحمراء، وتنشط فيتامين د لامتصاص الكالسيوم.
6) أمراض الكلى: المتلازمة الكلوية فقد كبير للبروتين مع تورم ونقص ألبومين، والتهاب الكبيبات يظهر بدم وبروتين في البول وارتفاع ضغط، والفشل الحاد انخفاض مفاجئ في الوظيفة قد يكون قبل كلوي من نقص التروية أو كلويًا من إصابة الأنسجة أو بعد كلوي من انسداد المسالك. الحصوات تسبب مغصًا شديدًا ودمًا بالبول.`],
    [/هضمي|كبد|gastro|hepat/i, `

شرح شامل لنقاط القسم:
1) الهضم والامتصاص: يبدأ هضم النشويات في الفم والبروتينات في المعدة، ويكتمل في الأمعاء الدقيقة بإنزيمات البنكرياس والعصارة الصفراوية. تمتص الزغابات المعوية العناصر الغذائية إلى الدم واللمف، وتمتص الأمعاء الغليظة الماء والأملاح.
2) حركة الجهاز الهضمي وإفرازاته: الحركات الدودية تدفع الطعام، والصمامات العضلية تنظم مروره وتمنع الارتجاع. حمض المعدة يقتل الميكروبات وينشط إنزيم الببسين، وزيادة الحمض أو ضعف حماية الغشاء المخاطي يسبب القرحة.
3) وظائف الكبد: يصنع الألبومين وعوامل التجلط، ويخزن الجليكوجين والفيتامينات والحديد، ويحول الأمونيا السامة إلى يوريا، ويكسر الأدوية والسموم، وينتج العصارة الصفراوية اللازمة لهضم الدهون.
4) اليرقان وأمراض الكبد: يرتفع البيليروبين قبل الكبد من تكسير الدم، أو داخل الكبد من التهابه، أو بعد الكبد من انسداد القنوات الصفراوية. التليف هو تندب مزمن يرفع ضغط الوريد البابي فيسبب الاستسقاء ودوالي المريء وتضخم الطحال، ويضعف صنع البروتينات وعوامل التجلط.
5) البنكرياس والمرارة: التهاب البنكرياس الحاد يسبب ألمًا شديدًا أعلى البطن ينتشر للظهر مع قيء وارتفاع إنزيمات البنكرياس، وأشيع أسبابه الحصوات والكحول. حصوات المرارة تسبب مغصًا بعد الأكل الدهني، والتهاب المرارة يضيف حمى وألمًا مستمرًا.
6) أمراض الأمعاء: التهاب الزائدة ألم ينتقل لأسفل البطن الأيمن، والانسداد المعوي ألم وقيء وانتفاخ وتوقف خروج الغازات، والنزيف الهضمي يظهر بقيء دموي أو براز أسود أو دموي حسب مكانه وسرعته.`],
    [/غدد|سكري|هرمون|endocrin|diabet/i, `

شرح شامل لنقاط القسم:
1) مبدأ عمل الهرمونات: تفرز الغدد الصماء هرموناتها في الدم لتصل إلى خلايا مستهدفة تحمل مستقبلات خاصة. معظم الأنظمة تنظم بالتغذية الراجعة السلبية: ارتفاع الهرمون أو أثره يوقف إفراز المزيد، وهو ما يحافظ على التوازن.
2) الغدة النخامية والوطاء: الوطاء يتحكم في النخامية بهرمونات محررة ومثبطة، والنخامية الأمامية تفرز هرمون النمو والبرولاكتين وهرمونات محفزة للدرقية والكظرية والغدد التناسلية. النخامية الخلفية تخزن الهرمون المضاد لإدرار البول والأوكسيتوسين.
3) الغدة الدرقية: هرموناتها ترفع معدل الأيض وحرارة الجسم وسرعة القلب. فرطها يسبب فقدان وزن وخفقانًا ورعشة وحساسية للحرارة، وقصورها يسبب خمولًا وزيادة وزن وحساسية للبرد وبطء نبض. اليود ضروري لصنع هرموناتها.
4) البنكرياس وسكر الدم: الأنسولين من خلايا بيتا يدخل الجلوكوز للخلايا ويخزن الطاقة ويخفض سكر الدم، والجلوكاجون يرفعه عند الصيام. السكري من النوع الأول نقص أنسولين مناعي، ومن النوع الثاني مقاومة أنسولين مع نقص نسبي. المضاعفات الحادة: الحماض الكيتوني وهبوط السكر، والمزمنة تصيب العين والكلى والأعصاب والأوعية.
5) الغدة الكظرية: قشرتها تفرز الكورتيزول المنظم للأيض والاستجابة للضغط، والألدوستيرون المنظم للصوديوم والضغط، وهرمونات جنسية. لبها يفرز الأدرينالين والنورأدرينالين في استجابة الكر والفر. زيادة الكورتيزول تسبب متلازمة كوشينج ونقصه مرض أديسون.
6) الكالسيوم والعظام: هرمون الغدة الجار درقية يرفع كالسيوم الدم من العظام والكلى والأمعاء، وفيتامين د يساعد امتصاصه، والكالسيتونين يخفضه. اضطراب هذا النظام يؤثر في العظام والعضلات ونظم القلب.`],
    [/عصبي|مخ|أعصاب|neuro/i, `

شرح شامل لنقاط القسم:
1) الخلية العصبية والإشارة: تنقل الخلية العصبية جهد فعل كهربيًا على طول محورها، ثم تنقل الإشارة كيميائيًا عبر المشبك بناقلات عصبية مثل الجلوتامات المثيرة وGABA المثبطة والدوبامين والسيروتونين والأستيل كولين. غمد الميالين يسرع التوصيل، وتضرره يبطئ الإشارات كما في التصلب المتعدد.
2) تنظيم الجهاز العصبي: القشرة المخية مسؤولة عن التفكير والحركة الإرادية والإحساس، والعقد القاعدية تنظم الحركة، والمخيخ ينسق التوازن والدقة، وجذع المخ يتحكم في التنفس والقلب والوعي، والحبل الشوكي ينقل الإشارات ويدير المنعكسات.
3) الإحساس والحركة: المسارات الحسية تصعد من الجسم إلى المخ، والمسارات الحركية تنزل من القشرة إلى العضلات. تحديد مكان الإصابة يعتمد على توزيع الضعف وفقد الإحساس: إصابة المخ تضعف النصف المقابل، وإصابة الحبل الشوكي تضعف ما أسفل مستواها، وإصابة العصب الطرفي تضعف منطقة توزيعه فقط.
4) السكتة الدماغية: إقفارية من جلطة أو انسداد شريان وهي الأشيع، أو نزفية من تمزق وعاء. الأعراض مفاجئة: ضعف نصف الجسم أو صعوبة كلام أو فقد بصر. الوقت حاسم لأن خلايا المخ تموت بسرعة، والأشعة المقطعية تستبعد النزيف قبل مذيب الجلطة.
5) الصرع والوعي: النوبة نشاط كهربي مفرط متزامن يسبب تشنجات أو فقد وعي أو تغير إحساس حسب منطقته. الوعي يعتمد على القشرة ونظام التنشيط في جذع المخ، وتدهوره قد يكون من نقص سكر أو أكسجين أو سموم أو إصابة مخية.
6) العدوى والأمراض التنكسية: التهاب السحايا حمى وتيبس رقبة وحساسية للضوء ويحتاج مضادًا سريعًا. باركنسون نقص دوبامين يسبب رعشة راحة وبطء حركة وتيبسًا، والزهايمر تدهور تدريجي في الذاكرة والمعرفة.`],
    [/دم|مناعة|hemat|immun/i, `

شرح شامل لنقاط القسم:
1) مكونات الدم وتكوينه: يتكون الدم من بلازما وخلايا: كريات حمراء تحمل الأكسجين بالهيموجلوبين، وكريات بيضاء تدافع ضد العدوى، وصفائح توقف النزيف. تصنع الخلايا في نخاع العظم بتأثير هرمونات مثل الإريثروبويتين من الكلى.
2) فقر الدم: نقص الهيموجلوبين أو كريات الدم الحمراء يسبب شحوبًا وإرهاقًا وضيق نفس وخفقانًا. يصنف حسب حجم الكرية: صغير الكريات غالبًا نقص حديد أو ثلاسيميا، وكبير الكريات نقص ب12 أو فولات، وطبيعي الحجم من نزيف أو مرض مزمن أو تكسير دم.
3) وقف النزيف والتجلط: عند إصابة وعاء تنقبض جدرانه وتلتصق الصفائح مكوّنة سدادة أولية، ثم تنشط عوامل التجلط مكوّنة شبكة فيبرين ثابتة. نقص الصفائح يسبب كدمات ونزيف لثة، ونقص عوامل التجلط يسبب نزيفًا عميقًا بالمفاصل والعضلات.
4) المناعة الفطرية والمكتسبة: الفطرية سريعة وغير متخصصة وتشمل الجلد والبلعميات والالتهاب، والمكتسبة متخصصة وبطيئة أول مرة لكنها تترك ذاكرة: الخلايا البائية تنتج الأجسام المضادة، والتائية تقتل الخلايا المصابة وتنظم الاستجابة. التطعيم يستغل ذاكرة المناعة.
5) اضطرابات المناعة: الحساسية استجابة مفرطة لمادة غير ضارة، وأمراض المناعة الذاتية هجوم على أنسجة الجسم نفسه، ونقص المناعة يزيد العدوى الشديدة والمتكررة. زرع الأعضاء يحتاج تثبيط مناعة لمنع الرفض.
6) أورام الدم: اللوكيميا تكاثر خبيث لخلايا الدم البيضاء في النخاع يزاحم صنع الخلايا الطبيعية فيسبب فقر دم وعدوى ونزيفًا. الليمفوما ورم بالعقد اللمفاوية، والمايلوما ورم بالخلايا البلازمية يؤثر في العظام والكلى.`],
    [/معدية|عدوى|ميكروب|infect/i, `

شرح شامل لنقاط القسم:
1) الميكروبات والمرض: البكتيريا والفيروسات والفطريات والطفيليات تسبب المرض بغزو الأنسجة أو إفراز سموم أو إثارة التهاب مدمر. شدة العدوى تعتمد على ضراوة الميكروب وعدد جرعته ومناعة الجسم وحالته العامة.
2) طرق الانتقال والوقاية: تنتقل العدوى بالهواء والرذاذ والطعام والماء والدم والاتصال الجنسي ولدغات الحشرات. الوقاية بغسل اليدين والتطعيم وتعقيم الأدوات وعزل الحالات المعدية ومكافحة النواقل.
3) استجابة الجسم: الحمى والالتهاب وزيادة كريات الدم البيضاء علامات دفاع، لكن الاستجابة المفرطة قد تسبب إنتانًا وهبوط ضغط وفشل أعضاء. الإنتان حالة طارئة تحتاج مضادًا سريعًا وسوائل ومراقبة.
4) التشخيص: المزارع من الدم أو البول أو البلغم تحدد الميكروب وحساسيته، والفحوصات المصلية والجزيئية تكشف الفيروسات، والأشعة تحدد مكان العدوى ومضاعفاتها. أخذ العينات قبل المضاد الحيوي عند الإمكان دون تأخير العلاج في الحالات الشديدة.
5) العلاج: المضادات الحيوية للبكتيريا فقط ولا تنفع مع الفيروسات، ومضادات الفيروسات لحالات محددة، ومضادات الفطريات والطفيليات حسب النوع. اختيار الدواء يعتمد على مكان العدوى والميكروب المحتمل وحساسية المريض ووظائف الكلى والكبد، وإساءة الاستخدام تسبب مقاومة.
6) عدوى مهمة: الالتهاب الرئوي والتهاب المسالك والتهاب السحايا والسل والتهاب الكبد الفيروسي والملاريا، ولكل منها أعراض مميزة وفحوصات وعلاج ووقاية بالتطعيم أو مكافحة الناقل.`]
  ];
  const genericExpansion = `

شرح شامل لنقاط القسم:
1) الفكرة الأساسية: افهم أولًا وظيفة هذا الجزء من الجسم وعلاقته ببقية الأعضاء، لأن معظم الأمراض تظهر عندما تختل هذه الوظيفة. اربط دائمًا بين التركيب التشريحي والوظيفة الفسيولوجية والعرض المرضي.
2) آلية حدوث المرض: حدد السبب ثم سلسلة التغيرات التي يحدثها في الخلية والنسيج والعضو، وكيف تنعكس هذه التغيرات أعراضًا يشكو منها المريض وعلامات يجدها الفاحص.
3) الأعراض والعلامات: رتبها من الأشيع إلى الأخطر، وانتبه للعلامات التحذيرية التي تستدعي تدخلًا عاجلًا، وقارن بين الحالات المتشابهة بنقاط التفرقة الحاسمة.
4) الفحوصات: اختر الفحص الذي يؤكد التشخيص أو يستبعد الخطر، وافهم ماذا تعني نتيجته الطبيعية وغير الطبيعية، ولا تطلب فحوصات لا تغير القرار العلاجي.
5) العلاج والمضاعفات: العلاج يعالج السبب ويخفف الأعراض ويمنع المضاعفات، مع متابعة الاستجابة والآثار الجانبية. معرفة المضاعفات المتوقعة تساعد على اكتشافها مبكرًا.
6) نقاط الربط للامتحان: الأسئلة غالبًا تربط عرضًا مميزًا بآلية أو فحص أو علاج محدد، فاحفظ العلاقات السببية لا الحقائق المنفصلة.`;

  const englishExpansions = [
    [/قلب|أوعية|cardio/i, `English Explanation:
1) Cardiac cycle: The atria contract first, then the ventricles. Valves open and close according to pressure differences, and heart sounds come from valve closure. A murmur means turbulent flow through a narrowed or leaking valve.
2) Cardiac output: Stroke volume is end-diastolic volume minus end-systolic volume. It rises with preload and contractility and falls with excessive afterload. Cardiac output equals stroke volume multiplied by heart rate.
3) Blood pressure: Arterial pressure depends on cardiac output and total peripheral resistance. Baroreceptors regulate it minute by minute, while the kidneys and the renin-angiotensin-aldosterone system control it long term through fluid volume.
4) Coronary circulation and ischemia: The heart muscle is supplied by the coronary arteries, mostly during diastole. Narrowing causes angina on exertion; sudden blockage by a clot causes myocardial infarction unless the artery is reopened quickly.
5) Heart failure: When the heart cannot pump enough blood, fluid accumulates in the lungs causing breathlessness and crackles, and in the body causing leg swelling and liver congestion. Treatment reduces fluid and cardiac workload and treats the cause.
6) Arrhythmias: Abnormal impulse formation or conduction causes rhythm disorders. Atrial fibrillation gives an irregular pulse and clot risk; ventricular tachycardia and fibrillation are life-threatening. The ECG is the key diagnostic test.`],
    [/تنفسي|رئة|respir|pulm/i, `English Explanation:
1) Ventilation: Inspiration is active, driven by the diaphragm and intercostal muscles expanding the chest; quiet expiration is passive. Lung compliance is how easily the lungs stretch, and airway resistance rises when airways narrow, as in asthma.
2) Gas exchange: Oxygen moves from alveoli to blood and carbon dioxide the opposite way, following partial pressure gradients. It depends on surface area, membrane thickness, and blood transit time. Most oxygen travels bound to hemoglobin; most carbon dioxide as bicarbonate.
3) Control of breathing: Brainstem centers respond mainly to carbon dioxide and blood acidity, and to severe oxygen lack through peripheral chemoreceptors. Carbon dioxide is therefore the strongest drive to breathe.
4) Ventilation-perfusion mismatch: Blood passing poorly ventilated alveoli leaves unoxygenated, the commonest cause of low blood oxygen in lung disease. Pulmonary embolism is the reverse: ventilated alveoli with too little blood flow.
5) Obstructive vs restrictive disease: Asthma and COPD narrow the airways, making expiration difficult and reducing FEV1. Restrictive diseases such as fibrosis reduce total lung volume and compliance. Spirometry separates the two patterns.
6) Infection: Pneumonia fills alveoli with exudate, impairing exchange and causing fever, cough, and sputum. Tuberculosis causes chronic cough, weight loss, and night sweats. Treatment combines the right antimicrobial, oxygen, and support.`],
    [/كلى|مسالك|renal|kidney/i, `English Explanation:
1) Glomerular filtration: The glomerulus filters plasma through a fine membrane that passes water, salts, and small waste products but blocks cells and most protein. The filtration rate, estimated from creatinine, is the main index of kidney function.
2) The tubules: The proximal tubule reabsorbs most water, sodium, glucose, and amino acids. The loop of Henle concentrates urine, and the distal tubule and collecting duct fine-tune sodium, potassium, and water under aldosterone and ADH.
3) Fluid and electrolytes: The kidneys maintain body fluid volume and sodium, potassium, calcium, and phosphate levels. High potassium is the most dangerous disturbance because it disturbs heart rhythm; sodium disorders mainly affect the brain.
4) Acid-base balance: The kidneys excrete hydrogen ions and reabsorb bicarbonate, correcting acidity slowly but effectively. In kidney failure acids accumulate, causing metabolic acidosis.
5) Blood pressure and hormones: The kidneys release renin when perfusion falls, activating angiotensin and aldosterone to raise pressure and retain sodium. They also produce erythropoietin for red cell production and activate vitamin D for calcium absorption.
6) Kidney diseases: Nephrotic syndrome loses large amounts of protein with swelling and low albumin; glomerulonephritis shows blood and protein in urine with hypertension. Acute kidney injury may be pre-renal, renal, or post-renal. Stones cause severe colic and blood in urine.`],
    [/هضمي|كبد|gastro|hepat/i, `English Explanation:
1) Digestion and absorption: Starch digestion starts in the mouth, protein in the stomach, and both finish in the small intestine with pancreatic enzymes and bile. Villi absorb nutrients into blood and lymph; the colon absorbs water and salts.
2) Motility and secretions: Peristalsis moves food along, and sphincters regulate passage and prevent reflux. Stomach acid kills microbes and activates pepsin; excess acid or weak mucosal protection causes ulcers.
3) Liver functions: The liver makes albumin and clotting factors, stores glycogen, vitamins, and iron, converts toxic ammonia to urea, breaks down drugs and toxins, and produces bile for fat digestion.
4) Jaundice and liver disease: Bilirubin rises pre-hepatically from blood breakdown, hepatically from liver inflammation, or post-hepatically from bile duct obstruction. Cirrhosis is chronic scarring that raises portal pressure, causing ascites, esophageal varices, and spleen enlargement.
5) Pancreas and gallbladder: Acute pancreatitis causes severe upper abdominal pain radiating to the back with vomiting and raised pancreatic enzymes; gallstones and alcohol are the commonest causes. Gallstones cause colic after fatty meals; cholecystitis adds fever and persistent pain.
6) Bowel diseases: Appendicitis pain moves to the right lower abdomen; bowel obstruction causes pain, vomiting, distension, and no passage of gas. Gastrointestinal bleeding appears as vomited blood or black or bloody stool depending on site and speed.`],
    [/غدد|سكري|هرمون|endocrin|diabet/i, `English Explanation:
1) How hormones work: Endocrine glands release hormones into the blood to reach target cells with specific receptors. Most systems use negative feedback: a rising hormone or its effect switches off further release, keeping balance.
2) Hypothalamus and pituitary: The hypothalamus controls the pituitary with releasing and inhibiting hormones. The anterior pituitary secretes growth hormone, prolactin, and hormones stimulating the thyroid, adrenal, and gonads. The posterior pituitary stores ADH and oxytocin.
3) Thyroid gland: Its hormones raise metabolic rate, body temperature, and heart rate. Excess causes weight loss, palpitations, tremor, and heat intolerance; deficiency causes sluggishness, weight gain, cold intolerance, and slow pulse. Iodine is essential for hormone production.
4) Pancreas and blood sugar: Insulin from beta cells moves glucose into cells, stores energy, and lowers blood sugar; glucagon raises it during fasting. Type 1 diabetes is autoimmune insulin deficiency; type 2 is insulin resistance with relative deficiency. Acute complications are ketoacidosis and hypoglycemia; chronic ones damage eyes, kidneys, nerves, and vessels.
5) Adrenal gland: The cortex secretes cortisol for metabolism and stress, aldosterone for sodium and pressure, and sex hormones. The medulla secretes adrenaline and noradrenaline for fight or flight. Excess cortisol causes Cushing syndrome; deficiency causes Addison disease.
6) Calcium and bone: Parathyroid hormone raises blood calcium from bone, kidney, and gut; vitamin D aids absorption; calcitonin lowers it. Disturbance affects bones, muscles, and heart rhythm.`],
    [/عصبي|مخ|أعصاب|neuro/i, `English Explanation:
1) The neuron and its signal: A neuron carries an electrical action potential along its axon, then passes the signal chemically across the synapse with neurotransmitters such as excitatory glutamate, inhibitory GABA, dopamine, serotonin, and acetylcholine. Myelin speeds conduction; its damage slows signals, as in multiple sclerosis.
2) Organization: The cerebral cortex handles thinking, voluntary movement, and sensation; the basal ganglia regulate movement; the cerebellum coordinates balance and precision; the brainstem controls breathing, heart, and consciousness; the spinal cord carries signals and runs reflexes.
3) Sensation and movement: Sensory pathways ascend to the brain and motor pathways descend to muscles. Lesion location follows the pattern of weakness and sensory loss: brain lesions weaken the opposite side, cord lesions weaken below their level, and peripheral nerve lesions weaken only their territory.
4) Stroke: Ischemic stroke from a clot or blocked artery is commonest; hemorrhagic stroke is from a ruptured vessel. Symptoms are sudden: one-sided weakness, speech difficulty, or vision loss. Time is critical because brain cells die quickly, and CT excludes bleeding before clot-dissolving treatment.
5) Epilepsy and consciousness: A seizure is excessive synchronized electrical activity causing convulsions, loss of consciousness, or altered sensation depending on its site. Consciousness depends on the cortex and brainstem activating system; it falls with low sugar, low oxygen, toxins, or brain injury.
6) Infection and degeneration: Meningitis gives fever, neck stiffness, and light sensitivity and needs rapid antibiotics. Parkinson disease is dopamine loss causing resting tremor, slow movement, and rigidity; Alzheimer disease is progressive memory and cognitive decline.`],
    [/دم|مناعة|hemat|immun/i, `English Explanation:
1) Blood components: Blood consists of plasma and cells: red cells carry oxygen with hemoglobin, white cells defend against infection, and platelets stop bleeding. Cells are made in the bone marrow under hormones such as renal erythropoietin.
2) Anemia: Low hemoglobin or red cells cause pallor, fatigue, breathlessness, and palpitations. By cell size: microcytic anemia is usually iron deficiency or thalassemia, macrocytic is B12 or folate deficiency, and normocytic comes from bleeding, chronic disease, or hemolysis.
3) Hemostasis and clotting: An injured vessel constricts, platelets stick forming a primary plug, then clotting factors build a stable fibrin mesh. Low platelets cause bruising and gum bleeding; clotting factor deficiency causes deep joint and muscle bleeding.
4) Innate and adaptive immunity: Innate immunity is fast and non-specific: skin, phagocytes, and inflammation. Adaptive immunity is specific and slower the first time but leaves memory: B cells make antibodies and T cells kill infected cells and regulate the response. Vaccination exploits immune memory.
5) Immune disorders: Allergy is an excessive response to a harmless substance, autoimmune diseases attack the body's own tissues, and immunodeficiency increases severe recurrent infections. Organ transplantation needs immunosuppression to prevent rejection.
6) Blood cancers: Leukemia is malignant white cell growth in the marrow crowding out normal production, causing anemia, infection, and bleeding. Lymphoma is a lymph node tumor; myeloma is a plasma cell tumor affecting bones and kidneys.`],
    [/معدية|عدوى|ميكروب|infect/i, `English Explanation:
1) Microbes and disease: Bacteria, viruses, fungi, and parasites cause disease by invading tissues, releasing toxins, or provoking damaging inflammation. Severity depends on virulence, dose, and the host's immunity and general condition.
2) Transmission and prevention: Infection spreads by air and droplets, food and water, blood, sexual contact, and insect bites. Prevention rests on hand washing, vaccination, sterilizing instruments, isolating infectious cases, and controlling vectors.
3) Body response: Fever, inflammation, and raised white cells are defense signs, but an excessive response causes sepsis with low pressure and organ failure. Sepsis is an emergency needing rapid antibiotics, fluids, and monitoring.
4) Diagnosis: Cultures from blood, urine, or sputum identify the microbe and its sensitivity; serology and molecular tests detect viruses; imaging locates infection and complications. Take samples before antibiotics when possible without delaying treatment in severe cases.
5) Treatment: Antibiotics treat bacteria only, not viruses; antivirals fit specific cases; antifungals and antiparasitics match their organisms. Drug choice depends on site, likely microbe, allergy, and kidney and liver function; misuse breeds resistance.
6) Key infections: Pneumonia, urinary infection, meningitis, tuberculosis, viral hepatitis, and malaria each have characteristic symptoms, tests, treatment, and prevention by vaccine or vector control.`]
  ];
  const genericEnglish = `English Explanation:
1) Core idea: First understand this part's function and its relation to other organs, because most diseases appear when that function fails. Always link anatomical structure to physiological function to clinical symptom.
2) Mechanism of disease: Identify the cause, then the chain of changes it produces in cell, tissue, and organ, and how those changes appear as symptoms the patient reports and signs the examiner finds.
3) Symptoms and signs: Order them from commonest to most dangerous, watch for red flags needing urgent action, and compare similar conditions by their decisive distinguishing points.
4) Investigations: Choose the test that confirms the diagnosis or excludes danger, understand what normal and abnormal results mean, and avoid tests that do not change management.
5) Treatment and complications: Treatment addresses the cause, relieves symptoms, and prevents complications, with monitoring of response and side effects. Knowing expected complications helps detect them early.
6) Exam links: Questions usually connect a distinctive symptom to a mechanism, test, or specific treatment, so learn causal relationships, not isolated facts.`;

  function expand(content) {
    if (content.points) {
      let mixed = content.summary;
      for (const [arabic, english] of content.points) mixed += "\n\n" + arabic + "\n" + english;
      return { summary: mixed, examPoints: content.examPoints };
    }
    let extra = genericExpansion;
    for (const [pattern, text] of expansions) if (pattern.test(title)) { extra = text; break; }
    let english = genericEnglish;
    for (const [pattern, text] of englishExpansions) if (pattern.test(title)) { english = text; break; }
    const arabicPoints = extra.split(/\n(?=\d+\))/).map((part) => part.trim()).filter((part) => /^\d+\)/.test(part));
    const englishPoints = english.split(/\n(?=\d+\))/).map((part) => part.trim()).filter((part) => /^\d+\)/.test(part));

  const deepPoints = [
    [/قلب|أوعية|cardio/i, [
      ["7) كهرباء القلب والتوصيل: تبدأ النبضة من العقدة الجيبية الأذينية في الأذين الأيمن، ثم تنتشر في الأذينين، وتتأخر قليلًا في العقدة الأذينية البطينية ليمتلئ البطينان، ثم تسري بسرعة في حزمة هس وفروعها وألياف بوركنجي لينقبض البطينان معًا. أي خلل في هذا التسلسل يظهر في رسم القلب ويسبب بطئًا أو تسرعًا أو حصارًا في التوصيل.", "Cardiac conduction: The impulse starts in the sinoatrial node, spreads through the atria, pauses briefly in the atrioventricular node so the ventricles fill, then races through the His bundle, its branches, and Purkinje fibers so both ventricles contract together. Any disturbance appears on the ECG as bradycardia, tachycardia, or heart block."],
      ["8) الصمامات وأمراضها: ضيق الصمام يجبر القلب على ضخ الدم عبر فتحة ضيقة فيتضخم جدار الحجرة قبله، وارتجاع الصمام يعيد جزءًا من الدم للخلف فيزيد حجم الحجرة. ضيق الصمام التاجي يسبب ضيق نفس واحتقان رئة، وضيق الأبهري يسبب إغماءً وألمًا صدريًا عند المجهود، وتسمع النفخات في توقيتات مختلفة من الدورة القلبية حسب الصمام المصاب.", "Valve disease: A narrowed valve forces the heart to push blood through a tight opening, thickening the chamber wall before it; a leaking valve lets blood flow backward, enlarging the chamber. Mitral stenosis causes breathlessness and lung congestion; aortic stenosis causes exertional fainting and chest pain. Murmurs occur at different times in the cycle depending on the valve."],
      ["9) تصلب الشرايين وعوامل الخطر: تتراكم الدهون والالتهاب في جدار الشريان مكوّنة لويحة تضيق مجراه، وتمزق اللويحة يطلق جلطة تسد الشريان فجأة. أهم عوامل الخطر التدخين وارتفاع الضغط والسكري وارتفاع الكوليسترول والسمنة وقلة الحركة، والوقاية بتعديل نمط الحياة وأدوية خفض الدهون والضغط والسكر.", "Atherosclerosis: Fat and inflammation build up in the artery wall forming plaque that narrows the lumen; plaque rupture triggers a clot that suddenly blocks the artery. Main risk factors are smoking, hypertension, diabetes, high cholesterol, obesity, and inactivity; prevention is lifestyle change plus lipid, pressure, and sugar control."],
      ["10) تشخيص أمراض القلب: رسم القلب يكشف النظم والإقفار وتضخم الحجرات، والموجات فوق الصوتية على القلب تري الحجرات والصمامات وقوة الانقباض، والتروبونين يرتفع عند موت خلايا عضلة القلب، والقسطرة تصور الشرايين التاجية وتعالج الضيق بالدعامة. اختيار الفحص يعتمد على السؤال السريري وخطورة الحالة.", "Cardiac diagnosis: The ECG shows rhythm, ischemia, and chamber enlargement; echocardiography images chambers, valves, and contraction strength; troponin rises when heart muscle cells die; catheterization images the coronary arteries and treats narrowing with a stent. Test choice depends on the clinical question and risk."],
      ["11) علاجات القلب الأساسية: الأسبرين ومضادات الصفائح تمنع الجلطات، وحاصرات بيتا تخفف عمل القلب ومعدله، ومثبطات الإنزيم المحول تخفض الضغط والحمل، ومدرات البول تزيل السوائل الزائدة، والستاتينات تخفض الكوليسترول وتثبت اللويحات. في الاحتشاء الحاد الأولوية إعادة فتح الشريان بأسرع ما يمكن.", "Core cardiac treatments: Aspirin and antiplatelets prevent clots, beta blockers reduce cardiac work and rate, ACE inhibitors lower pressure and load, diuretics remove excess fluid, and statins lower cholesterol and stabilize plaque. In acute infarction the priority is reopening the artery as fast as possible."],
      ["12) مضاعفات يجب الانتباه لها: فشل القلب، واضطرابات النظم الخطيرة، والصدمة القلبية بهبوط الضغط وضعف تروية الأعضاء، والجلطات المنتقلة للمخ، والموت المفاجئ. العلامات التحذيرية ألم صدري شديد وضيق نفس مفاجئ وإغماء وخفقان مع دوار، وكلها تستدعي تقييمًا طارئًا.", "Complications to watch: Heart failure, dangerous arrhythmias, cardiogenic shock with low pressure and poor organ perfusion, emboli to the brain, and sudden death. Warning signs are severe chest pain, sudden breathlessness, fainting, and palpitations with dizziness, all needing emergency assessment."]
    ]],
    [/تنفسي|رئة|respir|pulm/i, [
      ["7) أحجام وسعات الرئة: حجم الهواء في النفس العادي، وحجم الاحتياطي الشهيقي والزفيري، والحجم المتبقي الذي لا يخرج أبدًا ويمنع انهيار الحويصلات. السعة الحيوية مجموع ما يمكن إخراجه بعد أعمق شهيق، وتنخفض في الأمراض التقييدية، بينما يزيد الحجم المتبقي في الانسداد المزمن بسبب احتباس الهواء.", "Lung volumes: Tidal volume is quiet breath size; inspiratory and expiratory reserves add extra capacity; residual volume never leaves and keeps alveoli open. Vital capacity falls in restrictive disease, while residual volume rises in chronic obstruction from air trapping."],
      ["8) نقل الغازات في الدم: منحنى ارتباط الهيموجلوبين بالأكسجين على شكل حرف S، فيتشبع بسهولة في الرئة ويحرر الأكسجين في الأنسجة المحتاجة، وتزيحه الحموضة والحرارة وثاني أكسيد الكربون لليمين فيحرر أكسجينًا أكثر. فقر الدم يقلل حمل الأكسجين حتى لو كان تشبع الدم طبيعيًا.", "Gas transport: The hemoglobin-oxygen curve is S-shaped, loading easily in the lungs and releasing oxygen in needy tissues; acidity, heat, and carbon dioxide shift it right, releasing more oxygen. Anemia reduces oxygen carriage even when saturation looks normal."],
      ["9) الربو بالتفصيل: التهاب مزمن يجعل الشعب مفرطة الحساسية فتتضيق عند الغبار والبرد والعدوى والمجهود، مع صفير وسعال وضيق نفس يتحسن بموسعات الشعب. العلاج الوقائي بالكورتيزون المستنشق يقلل الالتهاب والنوبات، وموسع الشعب السريع للإنقاذ وقت النوبة فقط.", "Asthma in detail: Chronic inflammation makes airways hyperreactive, narrowing with dust, cold, infection, and exertion, causing wheeze, cough, and breathlessness relieved by bronchodilators. Inhaled corticosteroids prevent attacks by reducing inflammation; rapid bronchodilators are rescue treatment."],
      ["10) الانسداد الرئوي المزمن: سببه الرئيسي التدخين الطويل، ويجمع التهاب الشعب المزمن بسعال وبلغم، وانتفاخ الرئة بتدمير جدران الحويصلات. يسبب ضيق نفس متزايدًا ونقص أكسجين، وعلاجه إيقاف التدخين وموسعات الشعب والأكسجين عند الحاجة والتطعيم ضد العدوى.", "COPD: Mainly from long smoking, combining chronic bronchitis with cough and sputum and emphysema destroying alveolar walls. It causes progressive breathlessness and low oxygen; treatment is smoking cessation, bronchodilators, oxygen when needed, and vaccination."],
      ["11) فشل التنفس: نوع أول نقص أكسجين مع ثاني أكسيد كربون طبيعي أو منخفض كما في الالتهاب الرئوي والوذمة، ونوع ثانٍ نقص أكسجين مع ارتفاع ثاني أكسيد الكربون كما في الانسداد الشديد وضعف عضلات التنفس. غازات الدم الشرياني هي الفحص الحاسم، والعلاج بالأكسجين ودعم التهوية وعلاج السبب.", "Respiratory failure: Type 1 is low oxygen with normal or low carbon dioxide, as in pneumonia and edema; type 2 adds raised carbon dioxide, as in severe obstruction or weak respiratory muscles. Arterial blood gases are decisive; treatment is oxygen, ventilatory support, and treating the cause."],
      ["12) الغشاء البلوري والصدر: السائل البلوري الزائد يضغط الرئة ويسبب ضيق نفس وخفوت أصوات التنفس، والهواء في التجويف البلوري ينهار معه جزء من الرئة بألم مفاجئ وضيق نفس، والنوع الضاغط منه طارئ يهدد الحياة ويحتاج تفريغًا فوريًا.", "Pleura and chest: Excess pleural fluid compresses the lung causing breathlessness and reduced breath sounds; air in the pleural space collapses part of the lung with sudden pain and breathlessness, and tension pneumothorax is life-threatening, needing immediate decompression."]
    ]],
    [/كلى|مسالك|renal|kidney/i, [
      ["7) تركيز البول وتخفيفه: عند نقص الماء يفرز الهرمون المضاد لإدرار البول فيزيد نفاذية القناة الجامعة للماء فيخرج بول قليل مركز، وعند زيادة الماء يتوقف إفرازه فيخرج بول كثير مخفف. عروة هنلي تصنع تدرج التركيز في لب الكلى الذي يجعل التركيز ممكنًا.", "Urine concentration: When water is lacking, ADH increases collecting duct water permeability, producing small volumes of concentrated urine; with excess water ADH stops and dilute urine flows. The loop of Henle builds the medullary gradient that makes concentration possible."],
      ["8) التعامل مع البوتاسيوم: معظم البوتاسيوم داخل الخلايا، والكلى تخرج الزائد بتأثير الألدوستيرون. ارتفاعه يحدث في الفشل الكلوي وبعض الأدوية ويهدد نظم القلب، وانخفاضه من القيء والإسهال ومدرات البول ويسبب ضعف عضلات واضطراب نظم أيضًا.", "Potassium handling: Most potassium is intracellular; kidneys excrete the excess under aldosterone. High potassium occurs in kidney failure and with some drugs and threatens heart rhythm; low potassium from vomiting, diarrhea, and diuretics causes muscle weakness and arrhythmia too."],
      ["9) التهابات المسالك: التهاب المثانة حرقان وتكرار بول دون حمى غالبًا، والتهاب حوض الكلى حمى ورعشة وألم خاصرة وخطره أكبر. أشيع ميكروب الإشريكية القولونية، والعلاج مضاد حيوي مناسب مع سوائل، وتكرار الالتهاب يستدعي البحث عن حصوات أو انسداد أو سكري.", "Urinary infections: Cystitis causes burning and frequency usually without fever; pyelonephritis adds fever, rigors, and loin pain and is more dangerous. E. coli is the commonest organism; treatment is a suitable antibiotic with fluids, and recurrence needs a search for stones, obstruction, or diabetes."],
      ["10) الفشل الكلوي المزمن: تدهور تدريجي لا يرجع غالبًا، أشيع أسبابه السكري وارتفاع الضغط. تظهر أعراضه متأخرة: إرهاق وحكة وغثيان وتورم وفقر دم واضطراب كالسيوم وعظام. يبطئ تقدمه ضبط السكر والضغط وتقليل البروتين والملح، ومرحلته النهائية تحتاج غسيلًا أو زرعًا.", "Chronic kidney disease: Gradual, usually irreversible decline, most often from diabetes and hypertension. Symptoms appear late: fatigue, itching, nausea, swelling, anemia, and calcium-bone disorder. Sugar and pressure control slow it; end stage needs dialysis or transplant."],
      ["11) الغسيل الكلوي: يزيل الفضلات والسوائل والأملاح الزائدة عندما تعجز الكلى، إما بترشيح الدم خارج الجسم أو عبر الغشاء البريتوني داخل البطن. ينقذ الحياة لكنه لا يعوض هرمونات الكلى، فيحتاج المريض علاج فقر الدم والعظام والضغط معه.", "Dialysis: Removes waste, fluid, and excess salts when kidneys fail, either filtering blood outside the body or across the peritoneal membrane. It saves life but does not replace kidney hormones, so anemia, bone, and pressure treatment continue."],
      ["12) تحليل البول: يكشف البروتين والدم والسكر والصديد والأسطوانات. البروتين الكبير يعني مرض كبيبات، والدم مع ألم مغصي يعني حصوة، والصديد مع أعراض يعني التهابًا، والأسطوانات الخلوية تشير لإصابة داخل الكلى نفسها.", "Urinalysis: Detects protein, blood, sugar, pus, and casts. Heavy protein means glomerular disease, blood with colic means a stone, pus with symptoms means infection, and cellular casts point to injury inside the kidney itself."]
    ]],
    [/هضمي|كبد|gastro|hepat/i, [
      ["7) ارتجاع المريء والقرحة: ارتجاع الحمض يسبب حرقة وصعودًا حامضًا يزيد عند الاستلقاء، وإهماله يلتهب المريء ويضيقه. قرحة المعدة والاثني عشر سببها غالبًا جرثومة المعدة أو المسكنات، وألم الاثني عشر يتحسن بالأكل ويعود ليلًا، ومضاعفاتها النزيف والثقب والانسداد.", "Reflux and ulcer: Acid reflux causes heartburn and sour regurgitation worse lying flat; neglect inflames and narrows the esophagus. Gastric and duodenal ulcers are usually from H. pylori or painkillers; duodenal pain eases with food and returns at night. Complications are bleeding, perforation, and obstruction."],
      ["8) التهاب الكبد الفيروسي: أنواعه أ وب وج ود وهـ، ينتقل أ وهـ بالطعام والماء الملوث، وب وج بالدم والاتصال الجنسي. يسبب إرهاقًا وغثيانًا ويرقانًا وارتفاع إنزيمات، وبعضه يزمن فيسبب تليفًا وسرطان كبد. التطعيم يقي من أ وب، وعلاج ج الحديث يشفي معظم الحالات.", "Viral hepatitis: Types A and E spread by contaminated food and water; B and C by blood and sex. It causes fatigue, nausea, jaundice, and raised enzymes; some become chronic causing cirrhosis and liver cancer. Vaccines prevent A and B; modern hepatitis C treatment cures most cases."],
      ["9) الاستسقاء واعتلال المخ الكبدي: تراكم السائل في البطن من ارتفاع ضغط الوريد البابي ونقص الألبومين، ويعالج بتقليل الملح ومدرات البول وبزل السائل عند الشدة. عجز الكبد عن إزالة الأمونيا يسبب اضطراب وعي ونوم ورعشة يدين، ويحفزه النزيف والعدوى والإمساك.", "Ascites and hepatic encephalopathy: Abdominal fluid accumulates from portal hypertension and low albumin, treated with salt restriction, diuretics, and drainage when tense. Failure to clear ammonia disturbs consciousness and sleep with hand tremor, triggered by bleeding, infection, and constipation."],
      ["10) أمراض الأمعاء الالتهابية: داء كرون يصيب أي جزء من الفم للشرج بقعًا متقطعة وبعمق الجدار، والتهاب القولون التقرحي يصيب القولون فقط بسطحه وباستمرار من المستقيم. كلاهما إسهال وألم ونقص وزن، ويعالجان بمضادات الالتهاب ومثبطات المناعة والجراحة عند المضاعفات.", "Inflammatory bowel disease: Crohn disease affects any part from mouth to anus in patches through the full wall; ulcerative colitis affects only the colon surface continuously from the rectum. Both cause diarrhea, pain, and weight loss, treated with anti-inflammatory and immune drugs and surgery for complications."],
      ["11) الإسهال والإمساك: الإسهال الحاد غالبًا عدوى وخطر الأكبر الجفاف خاصة عند الأطفال، والمزمن قد يكون سوء امتصاص أو التهابًا أو قولونًا عصبيًا. الإمساك من قلة الألياف والماء والحركة أو أدوية أو قصور درقية، ودم البراز أو نقص الوزن معه يستدعي فحصًا.", "Diarrhea and constipation: Acute diarrhea is usually infection, its main danger dehydration especially in children; chronic diarrhea may be malabsorption, inflammation, or irritable bowel. Constipation comes from low fiber, water, and movement, drugs, or hypothyroidism; blood or weight loss with it needs investigation."],
      ["12) سرطانات الجهاز الهضمي: سرطان القولون يرتبط باللحوم المصنعة والسمنة والتدخين ويظهر بتغير عادة الإخراج ودم وفقر دم، والمنظار والفحص المبكر ينقذان الحياة. سرطان الكبد ينشأ غالبًا على تليف مزمن، وسرطان البنكرياس صامت غالبًا حتى يتقدم.", "GI cancers: Colon cancer links to processed meat, obesity, and smoking, presenting with changed bowel habit, blood, and anemia; colonoscopy and screening save lives. Liver cancer usually arises on chronic cirrhosis; pancreatic cancer is often silent until advanced."]
    ]],
    [/غدد|سكري|هرمون|endocrin|diabet/i, [
      ["7) مضاعفات السكري المزمنة: ارتفاع السكر الطويل يضر الأوعية الصغيرة في العين فيهدد البصر، وفي الكلى فيسبب بروتينًا بالبول وفشلًا، وفي الأعصاب فيسبب تنميلًا وألمًا بالقدمين، ويضر الأوعية الكبيرة فيزيد الجلطات القلبية والمخية. ضبط السكر والضغط والدهون والفحص الدوري يمنع معظمها.", "Chronic diabetes complications: Long high sugar damages small vessels in the eye threatening vision, in the kidney causing proteinuria and failure, and in nerves causing foot tingling and pain, and large vessels raising heart and brain clots. Controlling sugar, pressure, and lipids with regular screening prevents most."],
      ["8) أدوية السكري: الميتفورمين يقلل إنتاج الكبد للجلوكوز ولا يسبب هبوطًا وحده، والسلفونيل يوريا تحفز إفراز الأنسولين وقد تهبط السكر، ومثبطات ناقل الصوديوم والجلوكوز تخرج السكر بالبول وتحمي القلب والكلى، والأنسولين حقن بأنواع سريعة وطويلة المفعول يحاكي إفراز الجسم.", "Diabetes drugs: Metformin reduces liver glucose output without causing hypoglycemia alone; sulfonylureas stimulate insulin release and may drop sugar; SGLT2 inhibitors excrete sugar in urine and protect heart and kidney; insulin injections, rapid and long acting, mimic body secretion."],
      ["9) اضطرابات النخامية: زيادة هرمون النمو قبل البلوغ عملقة وبعده ضخامة أطراف وملامح، وزيادة البرولاكتين تسبب إفراز لبن واضطراب دورة، وقصور النخامية ينقص هرمونات الدرقية والكظرية والتناسلية معًا فيهدد الحياة عند نقص الكورتيزول.", "Pituitary disorders: Excess growth hormone before puberty causes gigantism and after it acromegaly; excess prolactin causes milk secretion and period disturbance; pituitary failure lowers thyroid, adrenal, and gonadal hormones together, life-threatening when cortisol is lacking."],
      ["10) السمنة والتمثيل الغذائي: تراكم الدهون خاصة بالبطن يسبب مقاومة أنسولين ويرفع الضغط والدهون وسكر الدم، وهو أساس المتلازمة الأيضية. العلاج تغيير نمط الحياة أولًا ثم أدوية وجراحات سمنة لحالات مختارة، وفقدان وزن بسيط يحسن السكر والضغط كثيرًا.", "Obesity and metabolism: Fat accumulation, especially abdominal, causes insulin resistance and raises pressure, lipids, and sugar, the basis of metabolic syndrome. Treatment is lifestyle first, then drugs and bariatric surgery for selected cases; modest weight loss greatly improves sugar and pressure."],
      ["11) هشاشة العظام: نقص كثافة العظم يجعله هشًا ينكسر من إصابة بسيطة، خاصة بعد انقطاع الطمث ومع تقدم العمر ونقص فيتامين د والكالسيوم والكورتيزون الطويل. الوقاية بالحركة والكالسيوم وفيتامين د وترك التدخين، والعلاج بأدوية تبني العظم أو تمنع تكسيره.", "Osteoporosis: Low bone density makes bone fragile, fracturing from minor injury, especially after menopause, with age, vitamin D and calcium lack, and long steroids. Prevention is exercise, calcium, vitamin D, and no smoking; treatment builds bone or prevents its breakdown."],
      ["12) اختبارات الغدد: تقاس الهرمونات وهرموناتها المحفزة معًا لتحديد مكان الخلل: ارتفاع المحفز مع نقص الهرمون يعني فشل الغدة نفسها، ونقصهما معًا يعني خلل النخامية أو الوطاء. اختبارات التحفيز والتثبيط تؤكد التشخيص عند الشك.", "Endocrine tests: Hormones and their stimulating hormones are measured together to locate the fault: high stimulator with low hormone means gland failure; both low means pituitary or hypothalamus disease. Stimulation and suppression tests confirm doubtful cases."]
    ]],
    [/عصبي|مخ|أعصاب|neuro/i, [
      ["7) الذاكرة والتعلم: الحصين في الفص الصدغي يثبت الذكريات الجديدة، والقشرة تخزنها طويلًا، واللوزة تربطها بالمشاعر. إصابة الحصين تمنع تكوين ذكريات جديدة مع بقاء القديمة، والنوم ضروري لتثبيت التعلم وترتيب الذاكرة.", "Memory and learning: The hippocampus in the temporal lobe consolidates new memories, the cortex stores them long term, and the amygdala links them to emotion. Hippocampal injury blocks new memory formation while old memories remain; sleep is essential for consolidating learning."],
      ["8) الأعصاب القحفية: اثنا عشر زوجًا تتحكم في الشم والبصر وحركة العين وعضلات الوجه والإحساس والسمع والتوازن والبلع والكلام وحركة اللسان. فحصها يحدد مكان الإصابة في جذع المخ أو مسار العصب، وشلل العصب الوجهي يضعف نصف الوجه كله بما فيه الجبهة.", "Cranial nerves: Twelve pairs control smell, vision, eye movement, facial muscles and sensation, hearing and balance, swallowing, speech, and tongue movement. Examining them localizes lesions in the brainstem or nerve path; facial nerve palsy weakens the whole half of the face including the forehead."],
      ["9) الصداع بأنواعه: الصداع النصفي نابض بنصف الرأس مع غثيان وحساسية للضوء وربما هالة بصرية، وصداع التوتر ضاغط كالحزام حول الرأس، والصداع العنقودي شديد حول عين واحدة مع دمع واحمرار. الصداع المفاجئ الأشد في الحياة أو مع حمى وتيبس رقبة أو ضعف عصبي طارئ.", "Headache types: Migraine throbs on one side with nausea, light sensitivity, and sometimes visual aura; tension headache squeezes like a band; cluster headache is severe around one eye with tearing and redness. Sudden worst-ever headache, or with fever, neck stiffness, or weakness, is an emergency."],
      ["10) اعتلال الأعصاب الطرفية: أشيع أسبابه السكري ونقص ب12 والكحول وبعض الأدوية، ويبدأ بتنميل وحرقان بالقدمين ثم اليدين كالجوارب والقفازات، وقد يضعف العضلات والمنعكسات. علاج السبب وضبط السكر يوقف تقدمه، وأدوية ألم الأعصاب تخفف الحرقان.", "Peripheral neuropathy: Commonest causes are diabetes, B12 deficiency, alcohol, and some drugs, starting with foot tingling and burning then hands, in stocking-glove pattern, sometimes weakening muscles and reflexes. Treating the cause and controlling sugar halt progress; nerve pain drugs ease burning."],
      ["11) التصلب المتعدد: مناعة ذاتية تهاجم ميالين المخ والحبل الشوكي بنوبات متفرقة: ضعف أو تنميل أو اضطراب بصر يتحسن ثم يعود، ويتراكم العجز مع الوقت. يشخص بالرنين المغناطيسي وبزل السائل الشوكي، وتقلل أدوية تعديل المناعة النوبات وتقدم المرض.", "Multiple sclerosis: Autoimmune attack on brain and cord myelin in scattered relapses: weakness, numbness, or visual disturbance that improves then returns, with disability accumulating. MRI and spinal fluid diagnose it; immune-modifying drugs reduce relapses and progression."],
      ["12) إصابات الرأس: الارتجاج اضطراب مؤقت دون نزيف، والنزيف فوق الجافية أو تحتها يضغط المخ ويهدد الحياة بتدهور الوعي بعد فترة تحسن أحيانًا. القيء المتكرر وتدهور الوعي وتفاوت حدقتي العين وضعف الأطراف علامات خطر تستدعي أشعة فورية.", "Head injury: Concussion is temporary disturbance without bleeding; epidural or subdural bleeding compresses the brain and threatens life, sometimes after a lucid interval. Repeated vomiting, falling consciousness, unequal pupils, and limb weakness are danger signs needing urgent imaging."]
    ]],
    [/دم|مناعة|hemat|immun/i, [
      ["7) فصائل الدم ونقله: فصائل ABO وريسوس تحدد توافق نقل الدم، ونقل دم غير متوافق يسبب تكسيرًا خطيرًا لكريات الدم. فصيلة O السالبة معطٍ عام للطوارئ، وAB الموجبة مستقبل عام للبلازما والدم تقريبًا، وفحص التوافق قبل النقل إلزامي.", "Blood groups and transfusion: ABO and Rh groups determine transfusion compatibility; incompatible blood causes dangerous red cell destruction. O negative is the emergency universal donor; AB positive is near-universal recipient. Compatibility testing before transfusion is mandatory."],
      ["8) تكسير الدم: يحدث داخل الأوعية أو في الطحال بسبب مناعة ذاتية أو عيوب بالكرية أو عدوى، ويظهر بيرقان وتضخم طحال وارتفاع بيليروبين وإنزيم LDH ونقص هابتوجلوبين. فقر الدم المنجلي والثلاسيميا أمراض وراثية في الهيموجلوبين تسبب تكسيرًا مزمنًا ومضاعفات بالأعضاء.", "Hemolysis: Red cells break inside vessels or in the spleen from autoimmunity, cell defects, or infection, showing jaundice, spleen enlargement, raised bilirubin and LDH, and low haptoglobin. Sickle cell disease and thalassemia are inherited hemoglobin disorders causing chronic hemolysis and organ damage."],
      ["9) الجلطات والسيولة: توازن دقيق بين التجلط ومنعه، فزيادة التجلط تسبب جلطات وريدية بالساق تنتقل للرئة، وجلطات شريانية تسبب سكتات واحتشاء. مضادات التجلط كالهيبارين والوارفارين والأدوية الحديثة تمنع الجلطات لكنها تزيد خطر النزيف فتحتاج موازنة ومتابعة.", "Clotting and anticoagulation: A fine balance between clotting and its prevention; excess clotting causes leg vein clots traveling to the lungs and arterial clots causing stroke and infarction. Heparin, warfarin, and newer anticoagulants prevent clots but raise bleeding risk, needing balance and monitoring."],
      ["10) الحساسية المفرطة: تفاعل مناعي سريع يطلق الهيستامين فيسبب حكة وطفحًا وتورم شفاه وضيق نفس وهبوط ضغط، وقد يقتل خلال دقائق. علاجه الفوري حقنة أدرينالين في العضل، ثم مضادات هيستامين وكورتيزون ومراقبة، وحمل قلم أدرينالين لمن تكررت معه.", "Anaphylaxis: A rapid immune reaction releasing histamine, causing itching, rash, lip swelling, breathlessness, and low pressure, potentially fatal within minutes. Immediate treatment is intramuscular adrenaline, then antihistamines, steroids, and observation; recurrent cases carry an adrenaline pen."],
      ["11) أمراض المناعة الذاتية: الذئبة الحمراء تصيب الجلد والمفاصل والكلى والدم، والتهاب المفاصل الروماتويدي يدمر المفاصل الصغيرة بتناظر، وكلاهما يحتاج مثبطات مناعة ومتابعة للأعضاء المصابة وعدوى محتملة من العلاج.", "Autoimmune diseases: Lupus affects skin, joints, kidneys, and blood; rheumatoid arthritis destroys small joints symmetrically. Both need immune suppression with monitoring of affected organs and possible treatment-related infection."],
      ["12) زرع نخاع العظم: يستبدل نخاعًا مريضًا بخلايا جذعية سليمة من المريض نفسه أو متبرع متوافق، ويعالج لوكيميا وفقر دم شديدًا ونقص مناعة وراثيًا. مخاطره العدوى أثناء نقص المناعة ورفض الجسم ومهاجمة خلايا المتبرع لأنسجة المريض.", "Bone marrow transplant: Replaces diseased marrow with healthy stem cells from the patient or a matched donor, treating leukemia, severe anemia, and inherited immunodeficiency. Risks are infection during immune suppression, rejection, and graft-versus-host disease."]
    ]],
    [/معدية|عدوى|ميكروب|infect/i, [
      ["7) مقاومة المضادات الحيوية: تنشأ من إساءة استخدام المضادات في نزلات فيروسية وجرعات ناقصة ومدة قصيرة، فتنجو البكتيريا المقاومة وتنتشر. الوقاية بوصف المضاد عند الحاجة فقط وبالمزرعة عند الإمكان وإكمال الجرعة الموصوفة وغسل اليدين في المستشفيات.", "Antibiotic resistance: Arises from misuse in viral colds, low doses, and short courses, letting resistant bacteria survive and spread. Prevention is prescribing only when needed, culturing when possible, completing prescribed courses, and hospital hand hygiene."],
      ["8) الحمى مجهولة السبب: حمى طويلة دون مصدر واضح بعد فحوصات أولية، أسبابها عدوى خفية كالسل وخراجات، أو أورام، أو أمراض مناعة ذاتية. يقود البحث تاريخ دقيق وفحص متكرر وفحوصات موجهة لا عشوائية.", "Fever of unknown origin: Prolonged fever without clear source after initial tests; causes include hidden infection such as tuberculosis and abscesses, tumors, or autoimmune disease. Careful history, repeated examination, and targeted tests guide the search."],
      ["9) عدوى الجهاز العصبي: التهاب السحايا والتهاب المخ طارئان، والهربس المخي يصيب الفص الصدغي بتغير سلوك وتشنجات ويعالج بمضاد فيروسي فوري. خراج المخ يسبب حمى وصداعًا وعجزًا بؤريًا ويحتاج مضادات وتصريفًا جراحيًا غالبًا.", "Nervous system infection: Meningitis and encephalitis are emergencies; herpes encephalitis affects the temporal lobe with behavior change and seizures, needing immediate antivirals. Brain abscess causes fever, headache, and focal deficit, usually needing antibiotics and surgical drainage."],
      ["10) الأمراض المنقولة جنسيًا: السيلان والكلاميديا والزهري وفيروس نقص المناعة والتهاب الكبد ب، كثير منها صامت وينقل العدوى ويسبب عقمًا ومضاعفات. الوقاية بالواقي والفحص والعلاج المبكر وعلاج الشريك، والتطعيم ضد الكبد ب وفيروس الورم الحليمي.", "Sexually transmitted infections: Gonorrhea, chlamydia, syphilis, HIV, and hepatitis B; many are silent yet transmit infection and cause infertility and complications. Prevention is condoms, testing, early treatment of patient and partner, and hepatitis B and HPV vaccination."],
      ["11) عدوى المستشفيات: ترتبط بالقساطر والتنفس الصناعي والجروح الجراحية، وميكروباتها غالبًا مقاومة للمضادات. الوقاية بغسل اليدين وتعقيم الأدوات وتقليل القساطر ومدة بقائها وعزل الحالات المعدية ومراجعة وصف المضادات.", "Hospital infections: Linked to catheters, ventilators, and surgical wounds, often with resistant microbes. Prevention is hand hygiene, instrument sterilization, minimizing catheters and their duration, isolating infectious cases, and antibiotic stewardship."],
      ["12) التطعيمات الأساسية: تحمي من الحصبة وشلل الأطفال والدفتيريا والتيتانوس والسعال الديكي والتهاب الكبد ب والدرن وغيرها حسب جدول كل بلد. مناعة القطيع تحمي من لا يستطيع التطعيم، وتراجع التطعيم يعيد أمراضًا كانت منقرضة تقريبًا.", "Core vaccinations: Protect against measles, polio, diphtheria, tetanus, whooping cough, hepatitis B, tuberculosis, and more by national schedule. Herd immunity protects those who cannot be vaccinated; falling coverage brings back nearly eliminated diseases."]
    ]]
  ];
  const genericDeep = [
    ["7) التشريح والعلاقات: مكان العضو وعلاقته بما حوله يفسر انتشار الألم والمضاعفات وطريقة الفحص والجراحة، فالألم قد يظهر بعيدًا عن مصدره عبر مسارات عصبية مشتركة.", "Anatomy and relations: An organ's position and neighbors explain pain radiation, complications, examination, and surgery; pain may appear far from its source through shared nerve pathways."],
    ["8) الفسيولوجيا والتنظيم: الجسم يحافظ على توازنه بحلقات تغذية راجعة عصبية وهرمونية، وفهم التنظيم الطبيعي يكشف أين انكسر التوازن في المرض وكيف يصلحه العلاج.", "Physiology and regulation: The body keeps balance through nervous and hormonal feedback loops; understanding normal regulation reveals where balance broke in disease and how treatment restores it."],
    ["9) الباثولوجيا الخلوية: إصابة الخلية قد تكون قابلة للرجوع بالتورم والتراكمات، أو لا رجعة فيها بالموت الخلوي المبرمج أو النخر، والالتهاب استجابة دفاعية قد تدمر النسيج إذا أفرطت أو طالت.", "Cellular pathology: Cell injury may be reversible with swelling and accumulations, or irreversible by apoptosis or necrosis; inflammation is a defense that damages tissue when excessive or prolonged."],
    ["10) الفحص السريري المنظم: معاينة ثم جس ثم قرع ثم سماع، بترتيب ثابت لا ينسى شيئًا، ومقارنة الناحيتين دائمًا. الفحص الجيد يضيق الاحتمالات قبل أي تحليل ويوجه الفحوصات بدقة.", "Systematic examination: Inspection, palpation, percussion, then auscultation, in fixed order missing nothing, always comparing both sides. Good examination narrows possibilities before any test and directs investigations precisely."],
    ["11) قراءة الفحوصات: قارن النتيجة بالمعدل الطبيعي وبأعراض المريض، وانتبه للاتجاه عبر الزمن لا لرقم واحد، وللأدوية والحالات التي تفسد النتيجة. الفحص لا يعالج وحده بل يجيب سؤالًا محددًا.", "Reading tests: Compare results with reference ranges and the patient's symptoms, watch trends over time not single numbers, and note drugs and conditions that distort results. A test answers a specific question; it does not treat by itself."],
    ["12) خطة العلاج والمتابعة: حدد هدف العلاج ومدته وعلامات نجاحه وخطة بديلة عند الفشل، وراجع الأدوية وتفاعلاتها وحالة الكلى والكبد، واشرح للمريض علامات الخطر وموعد المراجعة.", "Treatment plan and follow-up: Define treatment goals, duration, success signs, and a backup plan, review drugs, interactions, kidney and liver state, and explain danger signs and review timing to the patient."]
  ];

    let mixed = content.summary;
    const total = Math.max(arabicPoints.length, englishPoints.length);
    for (let i = 0; i < total; i++) {
      if (arabicPoints[i]) mixed += "\n\n" + arabicPoints[i];
      if (englishPoints[i]) mixed += "\n" + englishPoints[i].replace(/^\d+\)\s*/, "");
    }
    let deep = genericDeep;
    for (const [pattern, points] of deepPoints) if (pattern.test(title)) { deep = points; break; }
    for (const [arabic, english] of deep) mixed += "\n\n" + arabic + "\n" + english;
    return { summary: mixed, examPoints: content.examPoints };
  }

  for (const [pattern, content] of topics) if (pattern.test(title)) return expand(content);
  return expand({
    summary: `قسم ${title} من كتاب ${book.title} يلخص أهم المفاهيم والحقائق الأساسية في هذا الموضوع، ويربط بين التركيب والوظيفة والأمراض المرتبطة بهما. ركز أثناء المذاكرة على التعريفات الأساسية، وآلية حدوث كل حالة، وأهم الأعراض والفحوصات والعلاج، لأن هذه هي النقاط التي تتكرر في الامتحانات والممارسة العملية.`,
    examPoints: "• افهم آلية حدوث الحالة قبل حفظ أعراضها.\n• اربط كل عرض بالسبب الفسيولوجي أو التشريحي وراءه.\n• راجع أهم الفحوصات التي تؤكد التشخيص.\n• قارن بين الحالات المتشابهة ونقاط التفرقة بينها."
  });
}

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
      id: uid(), title, ncbi: ncbi || undefined, divisionSource,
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
    await waitForSummary(book, section);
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
    await waitForSummary(book, section, 75000);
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
      const local = window.generateSectionQuestions(section, count - generated.length,
        [...usedTexts, ...generated.map((q) => q.text)]);
      generated = [...generated, ...local];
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
      await waitForSummary(book, section, 75000);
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
    navigator.serviceWorker.register("sw.js?v=122", { updateViaCache: "none" })
      .then((registration) => {
        registration.update().catch(() => {});
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") registration.update().catch(() => {});
        });
      })
      .catch((error) => console.warn("تعذر تشغيل وضع الأوفلاين:", error));
  }
})();
