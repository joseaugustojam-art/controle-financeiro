/* Camada de dados do GESFI: API Netlify + armazenamento local IndexedDB.
   Dados financeiros ficam separados por usuário e sincronizam quando a conexão retorna. */
(() => {
  const tk = () => localStorage.getItem('cf_tk');
  const DB_NAME = 'gesfi-local', DB_VERSION = 1, STORE = 'accounts';
  let idb;
  const openDB = () => idb || (idb = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  }));
  async function readLocal(key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const r = db.transaction(STORE).objectStore(STORE).get(key);
      r.onsuccess = () => resolve(r.result || null);
      r.onerror = () => reject(r.error);
    });
  }
  async function writeLocal(key, value) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }
  async function api(p, o = {}) {
    const r = await fetch('/api' + p, { ...o, headers: { 'content-type': 'application/json', ...(tk() ? { authorization: 'Bearer ' + tk() } : {}), ...(o.headers || {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Erro ' + r.status), { code: j.code || String(r.status), status: r.status });
    return j;
  }
  window.CFAPI = api;
  let docs = {}, baseDocs = {}, subs = [], timer = null, me = null, version = null;
  let dirty = false, syncing = false, conflict = false, cacheKey = null, changeSeq = 0;
  const clone = d => JSON.parse(JSON.stringify(d || {}));
  const stable = v => v === undefined ? 'undefined' : v === null ? 'null' : Array.isArray(v) ? '[' + v.map(stable).join(',') + ']' : typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v);
  const equal = (a,b) => stable(a) === stable(b);
  const uid = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  const snap = () => ({ docs: Object.entries(docs).map(([id,d]) => ({ id, data: () => d })) });
  const notify = () => subs.forEach(f => f(snap()));
  const status = (mode, message) => {
    window.CFOFFLINE = mode === 'offline';
    window.CFSYNC_CONFLICT = mode === 'conflict';
    window.dispatchEvent(new CustomEvent('cf-sync-status', { detail: { mode, message } }));
  };
  const saveCache = async () => {
    if (cacheKey) await writeLocal(cacheKey, { me, docs: clone(docs), baseDocs: clone(baseDocs), version, dirty, savedAt: Date.now() });
  };
  function mergeRemote(remote, localSnapshot = docs, baseSnapshot = baseDocs) {
    const merged = clone(remote), ids = new Set([...Object.keys(baseSnapshot), ...Object.keys(localSnapshot), ...Object.keys(remote)]);
    const clashes = [];
    ids.forEach(id => {
      const b = baseSnapshot[id], l = localSnapshot[id], r = remote[id];
      const lc = !equal(l, b), rc = !equal(r, b);
      if (lc && rc && !equal(l, r)) clashes.push(id);
      else if (lc) { if (l === undefined) delete merged[id]; else merged[id] = clone(l); }
    });
    return { merged, clashes };
  }
  async function syncNow() {
    if (!me || !cacheKey || !navigator.onLine || syncing || conflict) return;
    syncing = true;
    const seqAtStart = changeSeq;
    const localAtStart = clone(docs);
    const baseAtStart = clone(baseDocs);
    try {
      const remote = await api('/data');
      const remoteDocs = remote.docs || {};
      const { merged, clashes } = mergeRemote(remoteDocs, localAtStart, baseAtStart);
      if (clashes.length) {
        conflict = true; dirty = true; await saveCache();
        status('conflict', 'Há alterações diferentes neste aparelho e no servidor. Os dados locais foram preservados; não houve sobrescrita. Entre em contato com o suporte antes de continuar em outro aparelho.');
        return;
      }
      if (!equal(merged, remoteDocs)) {
        const saved = await api('/data', { method: 'PUT', body: JSON.stringify({ docs: merged, baseVersion: remote.version ?? null }) });
        version = saved.version;
      } else version = remote.version ?? null;
      const latestLocal = docs;
      baseDocs = clone(merged);
      docs = changeSeq === seqAtStart ? merged : latestLocal;
      dirty = !equal(docs, baseDocs);
      await saveCache(); notify();
      if (dirty) scheduleSync();
      else status('online', 'Dados sincronizados.');
    } catch (e) {
      if (e.status === 409) {
        conflict = true; dirty = true; await saveCache();
        status('conflict', 'O servidor recebeu uma alteração concorrente. Seus dados locais foram preservados; nenhuma alteração foi descartada.');
      } else status('offline', 'Sem internet: seus lançamentos estão salvos neste aparelho e serão sincronizados quando a conexão voltar.');
    } finally { syncing = false; }
  }
  const scheduleSync = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { saveCache().then(syncNow); }, 350);
  };
  const flush = () => {
    changeSeq++;
    dirty = true;
    return saveCache().then(() => {
      if (!navigator.onLine) status('offline', 'Sem internet: lançamento salvo neste aparelho. A sincronização ocorrerá quando a conexão voltar.');
      else scheduleSync();
    });
  };
  window.CFLOAD = async () => {
    const token = tk();
    if (!token) throw Object.assign(new Error('Faça login para continuar.'), { status: 401 });
    try {
      me = await api('/me');
      localStorage.setItem('cf_uid', me.id);
      cacheKey = 'user:' + me.id;
      const local = await readLocal(cacheKey);
      const remote = await api('/data');
      version = remote.version ?? null;
      docs = clone(remote.docs || {});
      baseDocs = clone(remote.docs || {});
      dirty = false; conflict = false;
      if (local && local.dirty) {
        docs = clone(local.docs || {});
        baseDocs = clone(local.baseDocs || {});
        dirty = true;
        await syncNow();
      }
      await saveCache();
      if (!conflict) status('online', 'Dados sincronizados.');
    } catch (e) {
      if (e.status === 401 || e.status === 403) throw e;
      // Nunca escolher automaticamente outro perfil: o cache precisa corresponder ao último usuário autenticado.
      const cachedId = localStorage.getItem('cf_uid');
      if (!cachedId) throw e;
      const cached = await readLocal('user:' + cachedId);
      if (!cached || !cached.me || cached.me.id !== cachedId || !cached.savedAt || Date.now()-cached.savedAt > 30*864e5) throw e;
      me = cached.me; cacheKey = 'user:' + me.id;
      docs = clone(cached.docs || {}); baseDocs = clone(cached.baseDocs || {});
      version = cached.version ?? null; dirty = !!cached.dirty; conflict = false;
      status('offline', 'Modo offline: dados salvos neste aparelho. Novos lançamentos serão sincronizados quando a internet voltar.');
    }
  };
  window.addEventListener('online', () => { if (dirty) { conflict = false; syncNow(); } else if (me) syncNow(); });
  window.addEventListener('offline', () => status('offline', 'Sem internet: os dados já baixados continuam disponíveis e novos lançamentos ficam salvos neste aparelho.'));
  const col = {
    doc: id => ({
      get: async () => ({ exists: id in docs, data: () => docs[id] }),
      set: d => { docs[id]=clone(d); notify(); return flush(); },
      update: d => { docs[id]={...(docs[id]||{}),...clone(d)}; notify(); return flush(); },
      delete: () => { delete docs[id]; notify(); return flush(); }
    }),
    add: d => { const id=uid(); docs[id]=clone(d); notify(); return flush().then(()=>({id})); },
    onSnapshot: f => { subs.push(f); f(snap()); return () => { subs=subs.filter(x=>x!==f); }; }
  };
  const sample = async () => {};
  sample.limits = async () => ({ images: { maxCount: 8 } });
  sample.json = async (_p,o) => {
    if (!navigator.onLine) throw Object.assign(new Error('A leitura de faturas por IA precisa de conexão com a internet.'), { code:'offline_ocr' });
    const imgs = await Promise.all(o.images.map(b=>new Promise((resolve,reject)=>{const f=new FileReader();f.onload=()=>resolve(f.result.split(',')[1]);f.onerror=reject;f.readAsDataURL(b)})));
    const id=uid();
    await api('/ocr-start',{method:'POST',body:JSON.stringify({id,images:imgs,texts:o.texts||[],meta:o.meta})});
    for(let i=0;i<110;i++){await new Promise(r=>setTimeout(r,i<4?1200:2000));const s=await api('/ocr-status?id='+id);if(s.status==='done')return s.data;if(s.status==='error')throw Object.assign(new Error(s.message||'Falha na leitura.'),{code:s.code||'ocr_error'});}
    throw Object.assign(new Error('Tempo esgotado na leitura da fatura.'),{code:'timeout'});
  };
  window.claude = { use: async n => n==='db'?{collection:()=>col}:n==='user'?{isOwner:async()=>false,id:async()=>(me&&me.id)||null}:n==='sample'?sample:null };
})();