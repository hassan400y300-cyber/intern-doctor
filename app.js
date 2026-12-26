"use strict";

/* ============================================================
   MedLattice — نسخة GitHub Pages
   البيانات منفصلة تمامًا لكل username:
   - محليًا: مفتاح تخزين خاص بكل username على الجهاز.
   - قاعدة البيانات (Firebase Firestore لو الإعدادات اتملت):
     مستند واحد لكل مستخدم تحت users/{uid}، وقواعد الأمان في
     README.md بتمنع أي username يشوف أو يعدّل بيانات غيره.
   ============================================================ */

const LS_USERS = "internDoctor.users.v1";
const LS_SESSION = "internDoctor.session.v1";
const dataKey = (username) => `internDoctor.data.${username}.v1`;
const pendingKey = (username) => `internDoctor.pendingSync.${username}.v1`;

let currentUser = null;
let userData = null;
let view = { name: "home" };
let viewStack = [];
let authMode = "login";
let syncState = "local"; // local | syncing | synced | offline
let termState = { query: "", category: "الكل", mode: "list", flashIndex: 0, flipped: false, studyIds: null, addOpen: false, newOpen: false };
let quizState = null;
let pickedCaseIds = null;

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
function saveLocalData() {
  if (!currentUser || !userData) return;
  localStorage.setItem(dataKey(currentUser), JSON.stringify(userData));
}
function saveData() {
  if (!currentUser || !userData) return;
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

async function initCloud(username, password, isRegister) {
  if (!cloud.config) { syncState = "local"; updateSyncChip(); return; }
  if (!navigator.onLine) { syncState = "offline"; updateSyncChip(); return; }
  try {
    syncState = "syncing"; updateSyncChip();
    if (!window.firebase) {
      const base = "https://www.gstatic.com/firebasejs/10.12.2/";
      await loadScript(base + "firebase-app-compat.js");
      await loadScript(base + "firebase-auth-compat.js");
      await loadScript(base + "firebase-firestore-compat.js");
    }
    if (!firebase.apps.length) firebase.initializeApp(cloud.config);
    cloud.auth = firebase.auth();
    cloud.db = firebase.firestore();

    // كل username له حساب Auth خاص بيه، وبالتالي uid خاص بيه.
    const email = `${username.toLowerCase()}@intern-doctor.app`;
    let credential;
    try {
      credential = await cloud.auth.signInWithEmailAndPassword(email, password);
    } catch (error) {
      if (isRegister || error.code === "auth/user-not-found" || error.code === "auth/invalid-credential") {
        credential = await cloud.auth.createUserWithEmailAndPassword(email, password);
      } else {
        throw error;
      }
    }
    cloud.uid = credential.user.uid;
    cloud.username = username;
    await pullFromCloud();
    await pushToCloud();
  } catch (error) {
    console.warn("تعذرت مزامنة قاعدة البيانات:", error);
    syncState = navigator.onLine ? "local" : "offline";
    updateSyncChip();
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
    console.warn("تعذر رفع البيانات لقاعدة البيانات:", error);
    syncState = navigator.onLine ? "local" : "offline";
    updateSyncChip();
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
  const isOnline = navigator.onLine;
  chip.className = "chip" + (isOnline ? " synced" : "");
  chip.innerHTML = `<span class="dot"></span>${isOnline ? "online" : "offline"}`;
}

window.addEventListener("online", () => {
  if (cloud.uid) { pullFromCloud().then(pushToCloud); }
  else if (currentUser) syncState = "local";
  updateSyncChip();
});
window.addEventListener("offline", () => { syncState = "offline"; updateSyncChip(); });

/* ---------------- التنقل ---------------- */
function navigate(name, params = {}, push = true) {
  if (push && currentUser && view.name !== name) viewStack.push(view);
  view = { name, ...params };
  if (push) history.pushState({ view: name }, "", `#${name}`);
  render();
  window.scrollTo({ top: 0 });
}
function goBackPage() {
  const previous = viewStack.pop();
  view = previous || { name: "home" };
  render();
  window.scrollTo({ top: 0 });
}
window.addEventListener("popstate", () => {
  // زر رجوع الموبايل/المتصفح يرجع صفحة صفحة.
  if (currentUser && view.name !== "home") goBackPage();
});

function render() {
  if (!currentUser) return renderAuth();
  const views = {
    home: renderHome,
    terms: renderTerms,
    books: renderBooks,
    book: renderBook,
    section: renderSection,
    cases: renderCases,
    quiz: renderQuiz,
    archive: renderArchive,
    archiveTest: renderArchiveTest
  };
  const main = (views[view.name] || renderHome)();
  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark">✚</div>
          <div>
            <h1>أهلًا يا ${escapeHtml(currentUser)}</h1>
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
  return `<button class="btn ghost back-btn" data-action="go-back">رجوع</button>`;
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
              <button type="button" class="toggle-password" data-target="auth-password" aria-label="إظهار password" title="إظهار password"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg></button>
            </div>
          </div>
          ${authMode === "register" ? `
          <div class="field">
            <label for="auth-re-password">re-password</label>
            <div class="password-wrap">
              <input id="auth-re-password" type="password" autocomplete="new-password" dir="ltr" required>
              <button type="button" class="toggle-password" data-target="auth-re-password" aria-label="إظهار re-password" title="إظهار re-password"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg></button>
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
      button.setAttribute("aria-label", (show ? "إخفاء " : "إظهار ") + label);
      button.title = (show ? "إخفاء " : "إظهار ") + label;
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
    errorEl.textContent = "الـ username يكون من 3 لـ 32 حرف أو رقم، من غير مسافات.";
    return;
  }
  if (password.length < 6) {
    errorEl.textContent = "password يكون 6 حروف أو أرقام على الأقل.";
    return;
  }

  const users = readUsers();
  const isRegister = authMode === "register";
  if (isRegister && $("#auth-re-password").value !== password) {
    errorEl.textContent = "password و re-password مش زي بعض.";
    return;
  }
  if (isRegister) {
    if (users[username]) { errorEl.textContent = "الـ username ده موجود، سجّل دخول."; return; }
    const salt = makeSalt();
    users[username] = { salt, hash: await hashPassword(password, salt), createdAt: Date.now() };
    writeUsers(users);
  } else {
    const record = users[username];
    if (!record || record.hash !== await hashPassword(password, record.salt)) {
      errorEl.textContent = "الـ username أو password غلط.";
      return;
    }
  }

  currentUser = username;
  userData = loadLocalData(username);
  saveLocalData(); // كاش محلي منفصل لكل username من أول دخول
  localStorage.setItem(LS_SESSION, username);
  termState = { query: "", category: "الكل", mode: "list", flashIndex: 0, flipped: false, studyIds: null, addOpen: false, newOpen: false };
  quizState = null;
  pickedCaseIds = null;
  viewStack = []; history.replaceState({ view: "home" }, "", "#home");
  view = { name: "home" };
  render();
  initCloud(username, password, isRegister);
}

async function logout() {
  try { if (cloud.auth) await cloud.auth.signOut(); } catch { /* الخروج المحلي يكفي */ }
  cloud.uid = null;
  cloud.username = null;
  currentUser = null;
  userData = null;
  quizState = null;
  localStorage.removeItem(LS_SESSION);
  authMode = "login";
  render();
}

/* ---------------- حسابات سريعة ---------------- */
function allTerms() {
  const seed = (window.SEED_TERMS || []).map((term) => ({
    id: `seed:${term.en.toLowerCase()}`, ...term, definition: "", example: "", custom: false
  }));
  const renamed = { "قلب وأوعية": "قلب و أوعية", "كلى ومسالك": "كلى و مسالك", "غدد وسكري": "غدد و سكري",
    "دم ومناعة": "دم و مناعة", "عضلات وعظام": "عضلات و عظام", "جهاز هضمي وكبد": "جهاز هضمي و كبد",
    "أطفال ونساء": "أطفال و نساء", "جراحة وطوارئ": "جراحة و طوارئ", "فحوصات وتشخيص": "فحوصات و تشخيص",
    "بادئات ولواحق": "بادئات و لواحق" };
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

/* ---------------- الصفحة الرئيسية ---------------- */
function renderHome() {
  const attempts = userData.attempts;
  const totalAnswered = attempts.reduce((sum, item) => sum + item.total, 0);
  const totalCorrect = attempts.reduce((sum, item) => sum + item.correct, 0);
  const accuracy = totalAnswered ? Math.round((totalCorrect / totalAnswered) * 100) : 0;
  const stats = [
    ["books", userData.books.length, "كتاب"],
    ["terms", userData.learnedTermIds.length, "مصطلح حفظته"],
    ["books", allQuestions().length, "سؤال محفوظ"],
    ["cases", allCases().length, "حالة"],
    ["books", attempts.length, "اختبار خلصته"],
    ["books", `${accuracy}%`, "الدقة"]
  ];
  return `
    <section class="hero clickable" data-action="nav" data-view="books">
      <h2>جاهز تذاكر يا ${escapeHtml(currentUser)}؟</h2>
      <p>ابعت اسم الكتاب ويتقسم لأقسامه، وكل قسم له ملخص واختبارات وحالات بالعدد اللي تحدده ومن غير تكرار.</p>
      <div class="hero-actions">
        <button class="btn" data-action="nav" data-view="books">ابدأ كتاب جديد</button>
        <button class="btn secondary" data-action="nav" data-view="terms">راجع المصطلحات</button>
      </div>
    </section>
    <section class="grid stats">
      ${stats.map(([target, num, label]) => `
        <article class="card clickable" data-action="nav" data-view="${target}">
          <div class="stat-num">${num}</div><div class="stat-label">${label}</div>
        </article>`).join("")}
    </section>
    <div class="section-head" data-action="nav" data-view="books"><h2>كتبي</h2><span>افتح الكتب</span></div>
    ${userData.books.length ? `<section class="grid cards">
      ${userData.books.map((book) => `
        <article class="card clickable" data-action="open-book" data-book="${book.id}">
          <h3>${escapeHtml(book.title)}</h3>
          <p>${book.sections.length} قسم</p>
        </article>`).join("")}
    </section>` : `<section class="card clickable empty" data-action="nav" data-view="books">لسه مفيش كتب. اضغط هنا وضيف أول كتاب.</section>`}
    <div class="section-head" data-action="nav" data-view="terms"><h2>المصطلحات الطبية</h2><span>افتح المصطلحات</span></div>
    <section class="grid cards">
      <article class="card clickable" data-action="nav" data-view="terms">
        <h3>قاموس المصطلحات</h3><p>${allTerms().length} مصطلح وبطاقات حفظ</p>
      </article>
      <article class="card clickable" data-action="nav" data-view="cases">
        <h3>الحالات المرضية</h3><p>${allCases().length} حالة محفوظة</p>
      </article>
    </section>`;
}

/* ---------------- المصطلحات ---------------- */
function termCategories() {
  return ["الكل", ...new Set(allTerms().map((term) => term.category).filter(Boolean))];
}
function filteredTerms() {
  const query = termState.query.trim().toLowerCase();
  return allTerms().filter((term) => {
    if (termState.studyIds && !termState.studyIds.includes(term.id)) return false;
    if (termState.category !== "الكل" && term.category !== termState.category) return false;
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
        ${term.custom ? `<button class="learn-btn" data-action="delete-term" data-id="${term.id}">حذف</button>` : ""}
        <button class="learn-btn ${learned ? "learned" : ""}" data-action="toggle-learned" data-id="${escapeHtml(term.id)}">
          ${learned ? "حفظته ✓" : "حفظته؟"}</button>
      </span>
    </div>
  </article>`;
}
function renderTerms() {
  const terms = filteredTerms();
  if (termState.flashIndex >= terms.length) termState.flashIndex = 0;
  const flashTerm = terms[termState.flashIndex];
  return `<div class="terms-view">
    <div class="terms-top-row">
      ${backButton()}
      <button class="btn ghost" data-action="toggle-new-terms">مصطلحات جديدة</button>
      <button class="btn ghost" data-action="toggle-add-term">ضيف مصطلح</button>
    </div>
    <section class="panel">
      <h2>المصطلحات الطبية</h2>
      <div class="form-grid">
        <div class="field">
          <label for="term-search">ابحث بالإنجليزي أو العربي</label>
          <input id="term-search" type="search" value="${escapeHtml(termState.query)}" placeholder="Hypertension أو ارتفاع ضغط الدم">
        </div>
      </div>
      <div class="chips">
        ${termCategories().map((category) => `
          <button class="chip-btn ${termState.category === category ? "active" : ""}"
            data-action="term-category" data-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`).join("")}
      </div>
      <div class="form-row mode-row">
        <button class="btn ghost" data-action="term-mode" data-mode="list">قائمة</button>
        <button class="btn ghost" data-action="term-mode" data-mode="flash">بطاقات حفظ</button>
        ${termState.studyIds ? `<button class="btn ghost" data-action="clear-study">كل المصطلحات</button>` : ""}
      </div>
    </section>

    ${(termState.newOpen || termState.addOpen) ? `<section class="panel">
      ${termState.newOpen ? `
      <div class="form-row" style="margin-top:14px">
        <div class="field">
          <label for="new-term-section">اكتب القسم اللي عاوز فيه المصطلحات</label>
          <input id="new-term-section" type="text" placeholder="القلب، الجراحة العامة، طب الأطفال، الأشعة">
        </div>
        <div class="field count-field">
          <label for="new-term-count">العدد</label>
          <input id="new-term-count" class="count-input" type="text" inputmode="numeric" pattern="[0-9]*" value="0">
        </div>
        <button class="btn" data-action="new-terms">مصطلحات جديدة</button>
      </div>
      <p class="muted small">اكتب أي قسم يعجبك، أو سيب الخانة فاضية واختار قسم من فوق.</p>` : ""}
      ${termState.addOpen ? `
      <div class="form-grid" style="margin-top:14px">
        <div class="field"><label for="add-term-en">المصطلح بالإنجليزي</label>
          <input id="add-term-en" type="text" dir="ltr" placeholder="Hypertension"></div>
        <button class="btn" data-action="add-term">إضافة المصطلح</button>
      </div>` : ""}
    </section>` : ""}

    ${termState.mode === "flash" ? `
      ${flashTerm ? `
        <section class="card flashcard" data-action="flip-card">
          <div>
            ${termState.flipped
              ? `<div class="term-ar">${escapeHtml(flashTerm.ar)}</div>
                 <span class="tag">${escapeHtml(flashTerm.category)}</span>`
              : `<div class="term-en">${escapeHtml(flashTerm.en)}</div><p class="muted">اضغط عشان تشوف المعنى</p>`}
          </div>
        </section>
        <div class="form-row" style="margin-top:14px">
          <button class="btn ghost" data-action="flash-prev">اللي قبله</button>
          <button class="btn ghost" data-action="toggle-learned" data-id="${escapeHtml(flashTerm.id)}">
            ${userData.learnedTermIds.includes(flashTerm.id) ? "حفظته ✓" : "حفظته؟"}</button>
          <button class="btn" data-action="flash-next">اللي بعده</button>
        </div>`
      : `<section class="card empty">مفيش مصطلحات مطابقة.</section>`}
    ` : `
      ${terms.length
        ? `<section class="grid cards" style="margin-top:16px">${terms.map(termCard).join("")}</section>`
        : `<section class="card empty" style="margin-top:16px">مفيش مصطلحات مطابقة.</section>`}
    `}
  </div>`;
}

/* ---------------- الكتب والأقسام ---------------- */
function renderBooks() {
  return `
    ${backButton()}
    <section class="panel">
      <h2>ابعت اسم الكتاب</h2>
      <div class="form-grid">
        <div class="field"><label for="book-title">اسم الكتاب</label>
          <input id="book-title" type="text" placeholder="Guyton and Hall"></div>
        <button class="btn" data-action="add-book">إضافة الكتاب</button>
      </div>
    </section>
    <div class="section-head"><h2>كتبي</h2></div>
    ${userData.books.length ? `<section class="grid cards">
      ${userData.books.map((book) => `
        <article class="card clickable" data-action="open-book" data-book="${book.id}">
          <h3>${escapeHtml(book.title)}</h3>
          <p>${book.sections.length} قسم</p>
          <div class="form-row" style="margin-top:14px">
            <button class="btn danger" data-action="delete-book" data-book="${book.id}">حذف الكتاب</button>
          </div>
        </article>`).join("")}
    </section>` : `<section class="card empty">لسه مفيش كتب محفوظة.</section>`}`;
}

function renderBook() {
  const book = findBook(view.bookId);
  if (!book) return renderBooks();
  return `
    ${backButton()}
    <section class="panel">
      <h2>${escapeHtml(book.title)}</h2>
      <div class="form-row">
        <div class="field"><label for="section-title">قسم جديد</label>
          <input id="section-title" type="text"></div>
        <button class="btn" data-action="add-section" data-book="${book.id}">إضافة قسم</button>
      </div>
    </section>
    <div class="section-head"><h2>أقسام الكتاب</h2></div>
    ${book.sections.length ? `<section class="grid cards">
      ${book.sections.map((section, index) => `
        <article class="card clickable" data-action="open-section" data-book="${book.id}" data-section="${section.id}">
          <span class="tag">قسم ${index + 1}</span>
          <h3 style="margin-top:10px">${escapeHtml(section.title)}</h3>
          <p>${section.questions.length} سؤال · ${section.cases.length} حالة</p>
          <div class="form-row" style="margin-top:14px">
            <button class="btn danger" data-action="delete-section" data-book="${book.id}" data-section="${section.id}">حذف القسم</button>
          </div>
        </article>`).join("")}
    </section>` : `<section class="card empty">لسه مفيش أقسام.</section>`}`;
}

function caseCard(item, showSource = false) {
  return `<article class="card">
    <h3>${escapeHtml(item.title)}</h3>
    ${showSource ? `<p>${escapeHtml(item.bookTitle)} · ${escapeHtml(item.sectionTitle)}</p>` : ""}
    <div class="case-story">${escapeHtml(item.story)}</div>
    ${item.questions ? `<div class="details-box"><strong>أسئلة الحالة</strong>\n${escapeHtml(item.questions)}</div>` : ""}
    <details class="details-box">
      <summary><strong>التشخيص والعلاج</strong></summary>
      <div>${escapeHtml(item.diagnosis || "")}</div>
      <div>${escapeHtml(item.treatment || "")}</div>
    </details>
  </article>`;
}

function renderSection() {
  const { book, section } = findSection(view.bookId, view.sectionId);
  if (!book || !section) return renderBooks();
  if (!section.summary || section.summary.includes("شرح مختلط عربي وإنجليزي") || !section.summary.includes("12)")) {
    const generated = generateSectionSummary(book, section);
    section.summary = generated.summary;
    section.examPoints = generated.examPoints;
    saveData();
  }
  const cases = pickedCaseIds
    ? section.cases.filter((item) => pickedCaseIds.includes(item.id))
    : section.cases;
  return `
    ${backButton()}
    <section class="panel">
      <span class="tag">${escapeHtml(book.title)}</span>
      <h2 style="margin-top:10px">${escapeHtml(section.title)}</h2>
      <div class="form-grid">
        <div class="field"><label for="section-summary">ملخص القسم</label>
          <textarea id="section-summary" style="min-height:420px">${escapeHtml(section.summary || "")}</textarea></div>
        <div class="field"><label for="section-exam">نقاط هامة</label>
          <textarea id="section-exam">${escapeHtml(section.examPoints || "")}</textarea></div>
        <div class="form-row">
          <button class="btn" data-action="save-pdf" data-book="${book.id}" data-section="${section.id}">حفظ PDF</button>
          <button class="btn ghost" data-action="generate-summary" data-book="${book.id}" data-section="${section.id}">ملخص جديد</button>
        </div>
      </div>
    </section>

    <section class="panel">
      <h3>اختبار القسم</h3>
      <div class="form-row">
        <button class="btn" data-action="start-quiz" data-book="${book.id}" data-section="${section.id}">ابدأ الاختبار</button>
        <button class="btn ghost" data-action="open-archive">الأرشيف</button>
      </div>
      ${section.questions.length ? `<div class="details-box">
        ${section.questions.map((question) => `
          <div class="form-row" style="justify-content:space-between">
            <span>${escapeHtml(question.text)}</span>
            <button class="btn danger" data-action="delete-question" data-book="${book.id}" data-section="${section.id}" data-id="${question.id}">حذف</button>
          </div>`).join("")}
      </div>` : ""}
    </section>

    <section class="panel">
      <h3>حالات القسم</h3>
      <p class="muted">${section.cases.length} حالة محفوظة</p>
      <div class="form-row">
        <div class="field count-field"><label for="case-count">عدد الحالات</label>
          <input id="case-count" class="count-input" type="text" inputmode="numeric" pattern="[0-9]*" value="0"></div>
        <button class="btn" data-action="pick-cases" data-book="${book.id}" data-section="${section.id}">اعرض الحالات</button>
        <button class="btn ghost" data-action="generate-cases" data-book="${book.id}" data-section="${section.id}">حالات جديدة</button>
      </div>
    </section>
    ${cases.length ? `<section class="grid cards" style="margin-top:16px">${cases.map((item) => caseCard(item)).join("")}</section>` : ""}`;
}

function renderCases() {
  const cases = allCases();
  const shown = pickedCaseIds ? cases.filter((item) => pickedCaseIds.includes(item.id)) : cases;
  return `
    ${backButton()}
    <section class="panel">
      <h2>الحالات المرضية</h2>
      <p class="muted">${cases.length} حالة محفوظة</p>
      <div class="form-row">
        <div class="field count-field"><label for="all-case-count">عدد الحالات</label>
          <input id="all-case-count" class="count-input" type="text" inputmode="numeric" pattern="[0-9]*" value="0"></div>
        <button class="btn" data-action="pick-all-cases">اعرض الحالات</button>
        <button class="btn ghost" data-action="generate-all-cases">حالات جديدة</button>
      </div>
    </section>
    ${shown.length
      ? `<section class="grid cards" style="margin-top:16px">${shown.map((item) => caseCard(item, true)).join("")}</section>`
      : `<section class="card empty" style="margin-top:16px">لسه مفيش حالات محفوظة.</section>`}`;
}

/* ---------------- الاختبار ---------------- */

function renderArchive() {
  const tests = (userData.attempts || []).filter((item) => item.questions);
  return `
    ${backButton()}
    <section class="panel">
      <h2>الأرشيف</h2>
      ${tests.length ? tests.map((test) => `
        <button class="quiz-option" data-action="open-archive-test" data-id="${test.id}">
          اختبار ${test.number} — ${escapeHtml(test.sectionTitle || "")} — ${test.correct} / ${test.total}
        </button>`).join("") : `<p class="muted">لسه مفيش اختبارات في الأرشيف.</p>`}
    </section>`;
}
function renderArchiveTest() {
  const test = (userData.attempts || []).find((item) => item.id === view.testId);
  if (!test?.questions) return renderArchive();
  return `
    ${backButton()}
    <section class="panel" style="text-align:center">
      <h2>اختبار ${test.number}</h2>
      <div class="stat-num">${test.correct} / ${test.total}</div>
      <p class="muted">${escapeHtml(test.sectionTitle || "")}</p>
    </section>
    ${test.questions.map((question, i) => `
      <section class="panel" style="margin-top:16px">
        <strong>سؤال ${i + 1} من ${test.questions.length}</strong>
        <h3 style="line-height:1.8">${escapeHtml(question.text)}</h3>
        ${question.options.map((option, optionIndex) => {
          let cls = "";
          if (optionIndex === question.answer) cls = "correct";
          else if (test.answers[i] === optionIndex) cls = "wrong";
          return `<div class="quiz-option ${cls}">${optionIndex + 1}. ${escapeHtml(option)}${optionIndex === question.answer ? " ✓" : test.answers[i] === optionIndex ? " ✗" : ""}</div>`;
        }).join("")}
        <p><strong>إجابتك:</strong> ${test.answers[i] !== null && test.answers[i] !== undefined ? escapeHtml(question.options[test.answers[i]]) : "—"}</p>
        <p><strong>الإجابة الصحيحة:</strong> ${escapeHtml(question.options[question.answer])}</p>
        ${question.explanation ? `<div class="details-box"><strong>الشرح:</strong> ${escapeHtml(question.explanation)}</div>` : ""}
      </section>`).join("")}`;
}

function renderQuiz() {
  if (!quizState) return renderBooks();
  const { questions, index, answers, finished } = quizState;
  if (finished) {
    const correct = answers.filter((answer, i) => answer === questions[i].answer).length;
    return `
      ${backButton()}
      <section class="panel" style="text-align:center">
        <h2>نتيجة الاختبار</h2>
        <div class="stat-num">${correct} / ${questions.length}</div>
        <p class="muted">الدقة ${questions.length ? Math.round((correct / questions.length) * 100) : 0}%</p>
        <div class="form-row" style="justify-content:center;margin-top:18px">
          <button class="btn" data-action="open-section" data-book="${quizState.bookId}" data-section="${quizState.sectionId}">ارجع للقسم</button>
          <button class="btn ghost" data-action="nav" data-view="home">الصفحة الرئيسية</button>
        </div>
      </section>
      ${questions.map((question, i) => `
        <section class="panel" style="margin-top:16px">
          <strong>سؤال ${i + 1} من ${questions.length}</strong>
          <h3 style="line-height:1.8">${escapeHtml(question.text)}</h3>
          ${question.options.map((option, optionIndex) => {
            let cls = "";
            if (optionIndex === question.answer) cls = "correct";
            else if (answers[i] === optionIndex) cls = "wrong";
            return `<div class="quiz-option ${cls}">${optionIndex + 1}. ${escapeHtml(option)}${optionIndex === question.answer ? " ✓" : answers[i] === optionIndex ? " ✗" : ""}</div>`;
          }).join("")}
          <p><strong>إجابتك:</strong> ${answers[i] !== null && answers[i] !== undefined ? escapeHtml(question.options[answers[i]]) : "—"}</p>
          <p><strong>الإجابة الصحيحة:</strong> ${escapeHtml(question.options[question.answer])}</p>
          ${question.explanation ? `<div class="details-box"><strong>الشرح:</strong> ${escapeHtml(question.explanation)}</div>` : ""}
        </section>`).join("")}`;
  }
  const answered = answers.filter((a) => a !== null && a !== undefined).length;
  return `
    ${backButton()}
    <section class="panel">
      <div class="form-row" style="justify-content:space-between">
        <strong>${questions.length} سؤال</strong>
        <span class="muted">${escapeHtml(quizState.sectionTitle)}</span>
      </div>
      <div class="progress"><div style="width:${(answered / questions.length) * 100}%"></div></div>
      <p class="muted">جاوبت ${answered} من ${questions.length}</p>
    </section>
    ${questions.map((question, qi) => `
      <section class="panel" style="margin-top:16px">
        <strong>سؤال ${qi + 1} من ${questions.length}</strong>
        <h2 style="line-height:1.8">${escapeHtml(question.text)}</h2>
        ${question.options.map((option, optionIndex) => {
          const cls = answers[qi] === optionIndex ? "chosen" : "";
          return `<button class="quiz-option ${cls}" data-action="answer" data-q="${qi}" data-index="${optionIndex}">
            ${optionIndex + 1}. ${escapeHtml(option)}</button>`;
        }).join("")}
      </section>`).join("")}
    <button class="btn block" style="margin-top:16px" data-action="finish-quiz">شوف النتيجة</button>`;
}

/* ---------------- الأفعال ---------------- */
function countValue(id) {
  const value = parseInt(($(id)?.value || "0").replace(/\D/g, ""), 10);
  return Number.isFinite(value) ? value : 0;
}

document.addEventListener("input", (event) => {
  const target = event.target;
  if (target.id === "quiz-count") {
    const digits = target.value.replace(/\D/g, "");
    target.value = digits ? String(Math.min(100, parseInt(digits, 10))) : "0";
    return;
  }
  if (target.classList?.contains("count-input")) {
    // أول رقم يكتبه يبدّل الصفر على طول: 0 ثم 5 تبقى 5 مش 05.
    const digits = target.value.replace(/\D/g, "");
    target.value = digits ? String(parseInt(digits, 10)) : "0";
    return;
  }
  if (target.id === "term-search") {
    termState.query = target.value;
    termState.flashIndex = 0;
    render();
    const search = $("#term-search");
    search.focus();
    search.setSelectionRange(search.value.length, search.value.length);
  }
});


function termCategoryFor(en) {
  const t = en.toLowerCase();
  const rules = [
    [/cardio|heart|angin|arrhythm|myocard|arter|aort|valv|hypertens|hypotens|tachycard|bradycard|atrial|ventric/, "قلب و أوعية"],
    [/neuro|brain|cerebr|mening|seizure|epilep|stroke|dementia|parkinson|migraine|coma|paralys/, "جهاز عصبي"],
    [/pulm|lung|respir|asthm|pneumon|bronch|pleur|dyspnea|hypox/, "جهاز تنفسي"],
    [/gastro|hepat|liver|intestin|colon|gastr|pancrea|gallbladder|jaundice|cirrhosis|diarrhea|constipat/, "جهاز هضمي و كبد"],
    [/nephro|renal|kidney|urinar|urine|bladder|prostat|dialysis/, "كلى و مسالك"],
    [/endocrin|diabet|thyroid|adrenal|pituitar|hormon|insulin|obesity/, "غدد و سكري"],
    [/hemat|anemia|leukem|platelet|hemoglobin|immun|antibod|lymph|transfusion/, "دم و مناعة"],
    [/osteo|fracture|arthr|muscle|tendon|ligament|sprain|spine|joint/, "عضلات و عظام"],
    [/pregnan|obstetric|pediatr|neonat|gynec|uter|ovar|menstru|childbirth|fetus/, "أطفال و نساء"],
    [/infect|virus|viral|bacter|sepsis|septic|fungal|parasit|tuberculosis|hepatitis/, "عدوى"],
    [/surgery|surgical|trauma|emergency|wound|hemorrhage|shock|burn/, "جراحة و طوارئ"],
    [/drug|dose|dosage|tablet|injection|antibiotic|analgesic|anesthes|prescription/, "أدوية"],
    [/diagnos|biopsy|ultrasound|x-ray|mri|ct scan|ecg|ekg|laboratory|screening/, "فحوصات و تشخيص"],
    [/anterior|posterior|proximal|distal|medial|lateral|superior|inferior|anatomy/, "تشريح"],
    [/pain|fatigue|nausea|vomit|dizz|edema|fever|symptom|cough|headache/, "أعراض عامة"]
  ];
  for (const [pattern, category] of rules) if (pattern.test(t)) return category;
  if (t.startsWith("-") || t.endsWith("-")) return "بادئات و لواحق";
  return "مصطلحاتي";
}
async function addTermAuto() {
  const en = $("#add-term-en").value.trim();
  if (!en) { toast("اكتب المصطلح بالإنجليزي."); return; }
  if (allTerms().some((term) => term.en.toLowerCase() === en.toLowerCase())) {
    toast("المصطلح ده موجود."); return;
  }
  if (!navigator.onLine) { toast("محتاج نت عشان أترجم المصطلح."); return; }
  toast("بترجم المصطلح...");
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
  if (!ar || ar.toLowerCase() === en.toLowerCase()) { toast("معرفتش أترجمه، جرّب تاني."); return; }
  userData.customTerms.unshift({
    id: `custom:${uid()}`, en, ar,
    category: termCategoryFor(en),
    definition: "", example: "", custom: true
  });
  termState.addOpen = false;
  saveData(); render(); toast("اتضاف المصطلح.");
}


function autoBookSections(title) {
  const t = title.toLowerCase();
  const templates = [
    [/guyton|physiology|وظائف الأعضاء|فسيولوجي/, ["مقدمة في وظائف الأعضاء", "الخلية و النقل عبر الغشاء", "القلب و الأوعية", "الجهاز التنفسي", "الكلى و توازن السوائل", "الجهاز الهضمي", "الغدد الصماء", "الجهاز العصبي", "العضلات", "الدم و المناعة"]],
    [/harrison|internal medicine|باطنة/, ["مقدمة", "الأمراض المعدية", "القلب و الأوعية", "الجهاز التنفسي", "الكلى و المسالك", "الجهاز الهضمي و الكبد", "الغدد و السكري", "الدم و الأورام", "الجهاز العصبي", "الروماتيزم و المناعة"]],
    [/robbins|pathology|باثولوجي/, ["إصابة الخلية و موتها", "الالتهاب", "إصلاح الأنسجة", "اضطرابات الدورة الدموية", "الأمراض الوراثية", "المناعة", "الأورام", "الأمراض المعدية", "القلب و الأوعية", "الرئة", "الكلى", "الكبد"]],
    [/netter|anatomy|تشريح/, ["الرأس و الرقبة", "الظهر و العمود الفقري", "الصدر", "البطن", "الحوض", "الطرف العلوي", "الطرف السفلي"]],
    [/katzung|pharmacology|فارماكولوجي|أدوية/, ["مبادئ علم الأدوية", "الجهاز العصبي الذاتي", "القلب و الأوعية", "الجهاز العصبي المركزي", "الهرمونات", "مضادات الميكروبات", "أدوية السرطان", "السموم"]],
    [/first aid/, ["الكيمياء الحيوية", "المناعة", "الميكروبيولوجي", "الباثولوجي", "الفارماكولوجي", "القلب و الأوعية", "الجهاز التنفسي", "الكلى", "الجهاز الهضمي", "الجهاز العصبي"]],
    [/biochem|كيمياء حيوية/, ["الأحماض الأمينية و البروتينات", "الإنزيمات", "الكربوهيدرات", "الدهون", "الأحماض النووية", "الفيتامينات", "الهرمونات"]],
    [/microbiology|ميكروبيولوجي|بكتيريا/, ["البكتيريا", "الفيروسات", "الفطريات", "الطفيليات", "المناعة", "مضادات الميكروبات"]],
    [/surgery|جراحة/, ["مبادئ الجراحة", "السوائل و الأملاح", "الصدمة", "الجروح و الالتئام", "جراحة البطن", "جراحة الصدر", "جراحة الأوعية", "الطوارئ"]],
    [/pediatric|أطفال/, ["النمو و التطور", "التغذية", "حديثي الولادة", "الأمراض المعدية", "القلب", "الجهاز التنفسي", "الجهاز الهضمي", "الجهاز العصبي"]],
    [/obstetric|gynecol|نساء|توليد/, ["الحمل الطبيعي", "الولادة", "مضاعفات الحمل", "أمراض النساء", "الأورام النسائية", "العقم و الخصوبة"]]
  ];
  for (const [pattern, sections] of templates) if (pattern.test(t)) return sections;
  return ["مقدمة", "القلب و الأوعية", "الجهاز التنفسي", "الجهاز الهضمي و الكبد", "الكلى و المسالك",
    "الغدد و السكري", "الدم و المناعة", "الجهاز العصبي", "العضلات و العظام", "الأمراض المعدية"];
}


function generateSectionSummary(book, section) {
  const title = section.title;
  const topics = [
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

document.addEventListener("click", (event) => {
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
  if (action === "generation") { toast("التوليد في السايت الكامل."); return; }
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
    render(); return;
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
  if (action === "new-terms") {
    const count = countValue("#new-term-count");
    if (!count) { toast("اختار العدد."); return; }
    const wanted = $("#new-term-section").value.trim();
    const category = wanted || (termState.category !== "الكل" ? termState.category : "");
    const learned = new Set(userData.learnedTermIds);
    let pool = allTerms().filter((term) => !learned.has(term.id));
    if (category) {
      pool = pool.filter((term) =>
        term.category === category || term.category.includes(category) || category.includes(term.category));
    }
    if (!pool.length) { toast("التوليد في السايت الكامل."); return; }
    const picked = shuffle(pool).slice(0, count);
    termState.studyIds = picked.map((term) => term.id);
    termState.category = "الكل";
    termState.query = "";
    termState.mode = "list";
    render();
    toast(`مصطلحات جديدة: ${picked.length}`);
    return;
  }
  if (action === "toggle-new-terms") { termState.newOpen = !termState.newOpen; render(); return; }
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
    if (!title) { toast("اكتب اسم الكتاب."); return; }
    const sectionTitles = autoBookSections(title);
    userData.books.unshift({
      id: uid(), title,
      sections: sectionTitles.map((sectionTitle) => ({
        id: uid(), title: sectionTitle, summary: "", examPoints: "", questions: [], cases: []
      }))
    });
    saveData(); render(); toast(`اتقسم الكتاب لـ ${sectionTitles.length} قسم.`); return;
  }
  if (action === "delete-book") {
    event.stopPropagation();
    if (!confirm("تحذف الكتاب ده؟")) return;
    userData.books = userData.books.filter((book) => book.id !== el.dataset.book);
    saveData(); render(); return;
  }
  if (action === "add-section") {
    const book = findBook(el.dataset.book);
    const title = $("#section-title").value.trim();
    if (!book || !title) { toast("اكتب اسم القسم."); return; }
    book.sections.push({ id: uid(), title, summary: "", examPoints: "", questions: [], cases: [] });
    saveData(); render(); return;
  }
  if (action === "delete-section") {
    event.stopPropagation();
    if (!confirm("تحذف القسم ده؟")) return;
    const book = findBook(el.dataset.book);
    if (book) book.sections = book.sections.filter((section) => section.id !== el.dataset.section);
    saveData(); render(); return;
  }

  if (action === "generate-summary") {
    const { book, section } = findSection(el.dataset.book, el.dataset.section);
    if (!book || !section) return;
    const generated = generateSectionSummary(book, section);
    section.summary = generated.summary;
    section.examPoints = generated.examPoints;
    saveData(); render(); toast("اتولد ملخص القسم من الكتاب."); return;
  }

  /* القسم: ملخص وPDF */
  if (action === "save-summary" || action === "save-pdf") {
    const { book, section } = findSection(el.dataset.book, el.dataset.section);
    if (!book || !section) return;
    section.summary = $("#section-summary").value;
    section.examPoints = $("#section-exam").value;
    saveData();
    if (action === "save-summary") { toast("اتحفظ الملخص."); return; }
    const overlay = document.createElement("div");
    overlay.className = "pdf-overlay";
    overlay.innerHTML = `
      <div class="pdf-sheet">
        <h3>حفظ الملخص PDF</h3>
        <button class="btn block" data-pdf="save">حفظ</button>
        <button class="btn block ghost" data-pdf="share">مشاركة</button>
        <button class="btn block ghost" data-pdf="cancel">إلغاء</button>
      </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener("click", async (event) => {
      const choice = event.target.closest("[data-pdf]")?.dataset.pdf;
      if (!choice && event.target !== overlay) return;
      overlay.remove();
      if (!choice || choice === "cancel") return;
      const blob = window.makeSummaryPdf(book, section);
      const fileName = section.title.replace(/[\\/:*?"<>|]/g, "-") + ".pdf";
      if (choice === "save") {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url; link.download = fileName;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast("اتحفظ الملخص PDF على الجهاز.");
      } else {
        const file = new File([blob], fileName, { type: "application/pdf" });
        try {
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: section.title });
          } else if (navigator.share) {
            await navigator.share({ title: section.title, text: section.summary || "" });
          } else {
            toast("المشاركة مش متاحة على الجهاز ده.");
          }
        } catch (error) { /* المستخدم لغى المشاركة */ }
      }
    });
    return;
  }

  /* الأسئلة والاختبار */

  if (action === "generate-questions") {
    const { section } = findSection(el.dataset.book, el.dataset.section);
    if (!section) return;
    const count = countValue("#quiz-count") || 10;
    const generated = window.generateSectionQuestions(section, count);
    if (!generated.length) { toast("كل أسئلة القسم موجودة عندك."); return; }
    generated.forEach((q) => section.questions.unshift({ id: uid(), ...q }));
    saveData(); render(); toast(`اتولد ${generated.length} سؤال جديد.`); return;
  }
  if (action === "generate-cases" || action === "generate-all-cases") {
    let book, section, count;
    if (action === "generate-cases") {
      ({ book, section } = findSection(el.dataset.book, el.dataset.section));
      count = countValue("#case-count") || 3;
    } else {
      book = userData.books[0];
      section = book?.sections[0];
      count = countValue("#all-case-count") || 3;
      if (!section) { toast("ضيف كتاب الأول."); return; }
    }
    if (!section) return;
    const generated = window.generateSectionCases(section, count);
    if (!generated.length) { toast("كل حالات القسم موجودة عندك."); return; }
    generated.forEach((c) => section.cases.unshift({ id: uid(), ...c }));
    pickedCaseIds = null;
    saveData(); render(); toast(`اتولدت ${generated.length} حالة جديدة.`); return;
  }
  if (action === "add-question") {
    const { section } = findSection(el.dataset.book, el.dataset.section);
    const text = $("#question-text").value.trim();
    const options = $("#question-options").value.split("\n").map((line) => line.trim()).filter(Boolean);
    const answer = parseInt($("#question-answer").value, 10);
    if (!section || !text || options.length < 2) { toast("اكتب السؤال واختيارين على الأقل."); return; }
    if (answer >= options.length) { toast("رقم الإجابة الصحيحة أكبر من الاختيارات."); return; }
    section.questions.unshift({
      id: uid(), text, options, answer,
      explanation: $("#question-explain").value.trim()
    });
    saveData(); render(); toast("اتضاف السؤال."); return;
  }
  if (action === "delete-question") {
    const { section } = findSection(el.dataset.book, el.dataset.section);
    if (section) section.questions = section.questions.filter((q) => q.id !== el.dataset.id);
    saveData(); render(); return;
  }
  if (action === "open-archive") { navigate("archive"); return; }
  if (action === "open-archive-test") { navigate("archiveTest", { testId: el.dataset.id }); return; }
  if (action === "start-quiz") {
    const { section } = findSection(el.dataset.book, el.dataset.section);
    const count = 20;
    if (!section) return;
    const usedTexts = (userData.attempts || []).flatMap((item) => (item.questions || []).map((q) => q.text));
    const generated = window.generateSectionQuestions(section, count, usedTexts);
    const questions = generated.map((q) => ({ id: uid(), ...q }));
    if (!questions.length) { toast("مفيش أسئلة جديدة متاحة."); return; }
    if (questions.length < count) toast(`اتولد ${questions.length} سؤال.`);
    quizState = {
      bookId: el.dataset.book, sectionId: el.dataset.section, sectionTitle: section.title,
      questions, index: 0, answers: Array(questions.length).fill(null), finished: false
    };
    navigate("quiz");
    return;
  }
  if (action === "answer") {
    if (!quizState) return;
    quizState.answers[parseInt(el.dataset.q || quizState.index, 10)] = parseInt(el.dataset.index, 10);
    render(); return;
  }
  if (action === "finish-quiz") {
    if (!quizState) return;
    quizState.finished = true;
    const correct = quizState.answers.filter((answer, i) => answer === quizState.questions[i].answer).length;
    const number = (userData.attempts || []).reduce((max, item) => Math.max(max, item.number || 0), 0) + 1;
    userData.attempts.unshift({
      id: uid(), number, date: Date.now(), total: quizState.questions.length, correct,
      bookId: quizState.bookId, sectionId: quizState.sectionId, sectionTitle: quizState.sectionTitle,
      questions: quizState.questions, answers: quizState.answers
    });
    saveData(); render(); return;
  }
  if (action === "next-question") {
    if (!quizState) return;
    if (quizState.index + 1 < quizState.questions.length) {
      quizState.index += 1;
    } else {
      quizState.finished = true;
      const correct = quizState.answers.filter((answer, i) => answer === quizState.questions[i].answer).length;
      const number = (userData.attempts || []).reduce((max, item) => Math.max(max, item.number || 0), 0) + 1;
      userData.attempts.unshift({
        id: uid(), number, date: Date.now(), total: quizState.questions.length, correct,
        bookId: quizState.bookId, sectionId: quizState.sectionId, sectionTitle: quizState.sectionTitle,
        questions: quizState.questions, answers: quizState.answers
      });
      saveData();
    }
    render(); return;
  }

  /* الحالات */
  if (action === "add-case") {
    const { section } = findSection(el.dataset.book, el.dataset.section);
    const title = $("#case-title").value.trim();
    const story = $("#case-story").value.trim();
    if (!section || !title || !story) { toast("اكتب عنوان الحالة والحالة."); return; }
    section.cases.unshift({
      id: uid(), title, story,
      questions: $("#case-questions").value.trim(),
      diagnosis: $("#case-diagnosis").value.trim(),
      treatment: $("#case-treatment").value.trim()
    });
    pickedCaseIds = null;
    saveData(); render(); toast("اتضافت الحالة."); return;
  }
  if (action === "pick-cases") {
    const { section } = findSection(el.dataset.book, el.dataset.section);
    const count = countValue("#case-count");
    if (!count) { toast("اختار عدد الحالات."); return; }
    if (!section?.cases.length) { toast("مفيش حالات محفوظة في القسم ده."); return; }
    pickedCaseIds = shuffle(section.cases).slice(0, count).map((item) => item.id);
    render(); return;
  }
  if (action === "pick-all-cases") {
    const count = countValue("#all-case-count");
    if (!count) { toast("اختار عدد الحالات."); return; }
    if (!allCases().length) { toast("مفيش حالات محفوظة."); return; }
    pickedCaseIds = shuffle(allCases()).slice(0, count).map((item) => item.id);
    render(); return;
  }
});

/* ---------------- البداية ---------------- */
(function init() {
  const savedUser = localStorage.getItem(LS_SESSION);
  if (savedUser && readUsers()[savedUser]) {
    currentUser = savedUser;
    userData = loadLocalData(savedUser);
    saveLocalData();
    view = { name: "home" };
    viewStack = []; history.replaceState({ view: "home" }, "", "#home");
    render();
    // من غير password ما نقدرش نفتح جلسة قاعدة بيانات جديدة؛
    // لو إعدادات Firebase موجودة، تسجيل الدخول من جديد بيكمل المزامنة.
    syncState = cloud.config ? "local" : "local";
    updateSyncChip();
  } else {
    renderAuth();
  }
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js?v=40", { updateViaCache: "none" }).catch((error) =>
      console.warn("تعذر تشغيل وضع الأوفلاين:", error));
  }
})();
