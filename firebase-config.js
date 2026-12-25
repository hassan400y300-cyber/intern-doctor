// ============================================================
// إعدادات قاعدة البيانات (Firebase) — المكان الوحيد اللي يتملى
// ============================================================
// النسخة دي بتشتغل محليًا على الجهاز من غير أي إعدادات.
// عشان تربطها بقاعدة بيانات Firestore:
//   1) اعمل مشروع Firebase وفعّل Authentication (Email/Password)
//      وفعّل Cloud Firestore.
//   2) من إعدادات المشروع انسخ firebaseConfig وحطّه مكان null تحت.
//   3) حط قواعد الأمان المكتوبة في README.md في Firestore Rules.
// بعدها بيانات كل username هتتزامن لوحدها تحت users/{uid}
// ومفيش username يقدر يشوف أو يعدّل بيانات غيره.
//
// مثال الشكل المطلوب (القيم دي أمثلة، مش قيم حقيقية):
// window.INTERN_DOCTOR_FIREBASE_CONFIG = {
//   apiKey: "...",
//   authDomain: "your-project.firebaseapp.com",
//   projectId: "your-project",
//   storageBucket: "your-project.appspot.com",
//   messagingSenderId: "...",
//   appId: "..."
// };

window.INTERN_DOCTOR_FIREBASE_CONFIG = {
  apiKey: "AIzaSyDeCjoaz3ZvCCF8nlqWjHXqxvTQv6QY6QQ",
  authDomain: "intern-doctor-b0611.firebaseapp.com",
  projectId: "intern-doctor-b0611",
  storageBucket: "intern-doctor-b0611.firebasestorage.app",
  messagingSenderId: "1055934297982",
  appId: "1:1055934297982:web:668f8c6812ed368903e52f"
};
