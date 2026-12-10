// 저장소 계층: Firebase(Firestore) 또는 데모(localStorage) 중 하나를 같은 인터페이스로 제공한다.
import { firebaseConfig } from './firebase-config.js?v=20261210b';
import { buildSample, SAMPLE_MEMBERS } from './sample.js?v=20261210b';

// 샘플(가상의 두 사람) 가계부는 실제 주소와 따로 떨어진 샘플 전용 사이트에서만 연다.
// 실제 주소(ih-money.web.app)에서는 ?demo=1 을 붙여도 샘플이 열리지 않는다. 내 PC(localhost)에서는 ?demo=1 로 시험할 수 있다.
const params = new URLSearchParams(location.search);
const DEMO_SITE = 'woori-gagyebu-demo';
const host = location.hostname;
const onDemoSite = host === `${DEMO_SITE}.web.app` || host === `${DEMO_SITE}.firebaseapp.com`;
const onLocal = host === 'localhost' || host === '127.0.0.1';
export const IS_DEMO = onDemoSite || (onLocal && params.has('demo'));
export const MEMBERS = IS_DEMO ? SAMPLE_MEMBERS : ['인원', '혜미'];

export const DEFAULT_SETTINGS = {
  categories: {
    income: ['월급', '부업', '알바', '금융', '기타'],
    variable: ['식비', '간식', '생활비', '쇼핑', '교통비', '취미/여가', '미용', '의료/건강',
      '여행', '선물', '경조사', '이벤트', '인형뽑기', '결혼 비용', '기타'],
    fixed: ['주거', '공과금', '보험', '통신/구독', '저축', '단기 적금', '기타'],
  },
  methods: {
    variable: ['신용카드', '체크카드', '현금/송금', '기타'],
    fixed: ['자동이체', '신용카드', '체크카드', '현금/송금', '기타'],
  },
  goals: Object.fromEntries(MEMBERS.map((m) => [m, 100000])),
  ignoredRecurring: [], // '매달 반복 아님'으로 표시한 가게 (사람|가게 키)
  budgets: Object.fromEntries(MEMBERS.map((m) => [m, {}])), // 사람별 소비지출 분류 월 예산 { 분류: 금액 }
  subcategories: { '식비': ['마트', '배달음식', '외식', '편의점'] }, // 분류별 하위 분류
  budgetCounts: {}, // 목표 횟수 { '통합': { '식비|배달음식': 4 } }
  budgetOrder: {}, // 목표 표시 순서 { '통합': ['식비|마트', '간식', …] } — 대시보드도 이 순서
  assetLinks: {}, // 수입·지출 자동 반영 { 사람: { account: 자산id, savings: 자산id|'', since: 'YYYY-MM-DD' } }
  budgetMoves: {}, // 그달만 예산 옮기기 { 'YYYY-MM': [{ id, from, to, amount }] } — 내역은 사실대로, 예산만 이동
  // 공유 문구에서 목표를 묶는 방법. 한 줄에 '묶음: 항목, 항목'. 식비 하위 분류는 따로 적지 않아도 식비로 묶인다.
  shareGroups: '카페: 간식\n생활비: 생활비, 용돈, 주유, 교통비, 경조사',
};

const FB_VERSION = '10.12.2';
const BATCH_LIMIT = 450;

export async function createStore({ onData, onAuth, onError }) {
  return firebaseConfig.apiKey && !IS_DEMO
    ? createFirebaseStore({ onData, onAuth, onError }) : createDemoStore({ onData, onAuth });
}

function mergeSettings(s) {
  const base = structuredClone(DEFAULT_SETTINGS);
  if (!s) return base;
  return {
    categories: { ...base.categories, ...(s.categories || {}) },
    methods: { ...base.methods, ...(s.methods || {}) },
    goals: { ...base.goals, ...(s.goals || {}) },
    ignoredRecurring: Array.isArray(s.ignoredRecurring) ? s.ignoredRecurring : [],
    budgets: { ...base.budgets, ...(s.budgets || {}) },
    subcategories: { ...base.subcategories, ...(s.subcategories || {}) },
    budgetCounts: { ...(s.budgetCounts || {}) },
    budgetOrder: { ...(s.budgetOrder || {}) },
    budgetMoves: { ...(s.budgetMoves || {}) },
    assetLinks: { ...(s.assetLinks || {}) },
    shareGroups: typeof s.shareGroups === 'string' ? s.shareGroups : base.shareGroups,
  };
}

/* ---------- Firebase ---------- */
async function createFirebaseStore({ onData, onAuth, onError }) {
  const base = `https://www.gstatic.com/firebasejs/${FB_VERSION}`;
  const [{ initializeApp }, fa, fs] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-firestore.js`),
  ]);
  const app = initializeApp(firebaseConfig);
  const auth = fa.getAuth(app);
  let db;
  try {
    db = fs.initializeFirestore(app, {
      localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }),
    });
  } catch {
    db = fs.getFirestore(app);
  }

  // assetHistory: 월별 자산 기록 { 'YYYY-MM': { 사람: { asset, debt, groups } } } — meta/assetHistory 문서 하나에 둔다
  const data = { tx: [], assets: [], settings: mergeSettings(null), assetHistory: {} };
  const loaded = { tx: false, assets: false, settings: false, history: false };
  let unsubs = [];
  const emit = () => onData({ ...data, ready: loaded.tx && loaded.assets && loaded.settings && loaded.history });
  const fail = (e) => onError(e.code === 'permission-denied'
    ? '이 계정은 가계부에 접근할 권한이 없습니다. firestore.rules에 이메일을 등록했는지 확인하세요.'
    : `데이터를 불러오지 못했습니다: ${e.message}`);

  fa.onAuthStateChanged(auth, (user) => {
    unsubs.forEach((u) => u());
    unsubs = [];
    onAuth(user ? { email: user.email, name: user.displayName } : null);
    if (!user) return;
    unsubs.push(fs.onSnapshot(fs.collection(db, 'tx'), (snap) => {
      data.tx = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      loaded.tx = true; emit();
    }, fail));
    unsubs.push(fs.onSnapshot(fs.collection(db, 'assets'), (snap) => {
      data.assets = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      loaded.assets = true; emit();
    }, fail));
    unsubs.push(fs.onSnapshot(fs.doc(db, 'meta', 'settings'), (snap) => {
      data.settings = mergeSettings(snap.exists() ? snap.data() : null);
      loaded.settings = true; emit();
    }, fail));
    unsubs.push(fs.onSnapshot(fs.doc(db, 'meta', 'assetHistory'), (snap) => {
      data.assetHistory = snap.exists() ? snap.data() : {};
      loaded.history = true; emit();
    }, fail));
  });

  async function chunked(ops) {
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
      const batch = fs.writeBatch(db);
      ops.slice(i, i + BATCH_LIMIT).forEach((op) => op(batch));
      await batch.commit();
    }
  }
  const stamp = () => ({ updatedAt: fs.serverTimestamp() });

  return {
    mode: 'firebase',
    async signIn() {
      const provider = new fa.GoogleAuthProvider();
      try {
        await fa.signInWithPopup(auth, provider);
      } catch (e) {
        if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') {
          await fa.signInWithRedirect(auth, provider);
        } else if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') {
          throw e;
        }
      }
    },
    // 로그아웃하면 이 기기에 남은 오프라인 사본(IndexedDB)도 지운다 — 같이 쓰는 PC에 가계부가 남지 않게
    async signOut() {
      await fa.signOut(auth);
      try {
        await fs.terminate(db);
        await fs.clearIndexedDbPersistence(db);
      } catch { /* 다른 탭이 열려 있으면 지우지 못한다: 로그인 정보는 이미 지워졌다 */ }
      location.reload();
    },
    addTx: (t) => fs.addDoc(fs.collection(db, 'tx'), { ...t, ...stamp() }),
    updateTx: (id, t) => fs.updateDoc(fs.doc(db, 'tx', id), { ...t, ...stamp() }),
    deleteTx: (id) => fs.deleteDoc(fs.doc(db, 'tx', id)),
    addAsset: (a) => fs.addDoc(fs.collection(db, 'assets'), { ...a, ...stamp() }),
    updateAsset: (id, a) => fs.updateDoc(fs.doc(db, 'assets', id), { ...a, ...stamp() }),
    deleteAsset: (id) => fs.deleteDoc(fs.doc(db, 'assets', id)),
    saveSettings: (s) => fs.setDoc(fs.doc(db, 'meta', 'settings'), s),
    // months: { 'YYYY-MM': 기록 } — 넘긴 달만 덮어쓰고 나머지 달은 그대로 둔다
    saveAssetHistory: (months) => fs.setDoc(fs.doc(db, 'meta', 'assetHistory'), months,
      { mergeFields: Object.keys(months).map((k) => new fs.FieldPath(k)) }),
    async bulk({ addTx = [], addAssets = [], deleteTx = [], deleteAssets = [], updateTx = [] }) {
      const ops = [
        ...deleteTx.map((id) => (b) => b.delete(fs.doc(db, 'tx', id))),
        ...updateTx.map(({ id, data: t }) => (b) => b.update(fs.doc(db, 'tx', id), { ...t, ...stamp() })),
        ...deleteAssets.map((id) => (b) => b.delete(fs.doc(db, 'assets', id))),
        ...addTx.map((t) => (b) => b.set(fs.doc(fs.collection(db, 'tx')), { ...t, ...stamp() })),
        ...addAssets.map((a) => (b) => b.set(fs.doc(fs.collection(db, 'assets')), { ...a, ...stamp() })),
      ];
      await chunked(ops);
    },
  };
}

/* ---------- 데모 (localStorage) ---------- */
function createDemoStore({ onData, onAuth }) {
  const KEY = 'gagyebu-demo-v3'; // 샘플 이름이 바뀌면 숫자를 올려 예전 샘플을 새로 만든다
  let data;
  try {
    data = JSON.parse(localStorage.getItem(KEY)) || null;
  } catch {
    data = null;
  }
  // 처음 열 때, 달이 바뀌었을 때, ?demo=reset 일 때 샘플 데이터로 채운다 (고친 내용은 그 달 동안 이 브라우저에만 남음)
  const now = new Date();
  const thisYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  if (!data || data.sampleFor !== thisYm || params.get('demo') === 'reset') {
    data = { ...buildSample(), sampleFor: thisYm };
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* 저장 공간 없음 */ }
  }
  data.settings = mergeSettings(data.settings);
  data.assetHistory = data.assetHistory || {};

  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()));
  const save = () => {
    try { localStorage.setItem(KEY, JSON.stringify(data)); } catch { /* 저장 공간 없음: 메모리에만 유지 */ }
    onData({ ...data, ready: true });
  };
  const upd = (list, id, patch) => list.map((x) => (x.id === id ? { ...x, ...patch } : x));

  // createStore가 끝나 앱이 저장소를 받은 뒤에 첫 데이터를 보낸다
  setTimeout(() => {
    onAuth({ email: 'demo', name: '데모' });
    onData({ ...data, ready: true });
  });

  return {
    mode: 'demo',
    async signIn() {},
    async signOut() {},
    async addTx(t) { data.tx = [...data.tx, { id: uid(), ...t }]; save(); },
    async updateTx(id, t) { data.tx = upd(data.tx, id, t); save(); },
    async deleteTx(id) { data.tx = data.tx.filter((x) => x.id !== id); save(); },
    async addAsset(a) { data.assets = [...data.assets, { id: uid(), ...a }]; save(); },
    async updateAsset(id, a) { data.assets = upd(data.assets, id, a); save(); },
    async deleteAsset(id) { data.assets = data.assets.filter((x) => x.id !== id); save(); },
    async saveSettings(s) { data.settings = mergeSettings(s); save(); },
    async saveAssetHistory(months) { data.assetHistory = { ...data.assetHistory, ...months }; save(); },
    async bulk({ addTx = [], addAssets = [], deleteTx = [], deleteAssets = [], updateTx = [] }) {
      const dt = new Set(deleteTx); const da = new Set(deleteAssets);
      const ut = new Map(updateTx.map((u) => [u.id, u.data]));
      data.tx = data.tx.map((x) => (ut.has(x.id) ? { ...x, ...ut.get(x.id) } : x));
      data.tx = [...data.tx.filter((x) => !dt.has(x.id)), ...addTx.map((t) => ({ id: uid(), ...t }))];
      data.assets = [...data.assets.filter((x) => !da.has(x.id)), ...addAssets.map((a) => ({ id: uid(), ...a }))];
      save();
    },
  };
}
