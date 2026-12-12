/* 手机端本地数据层 —— 用 IndexedDB 复刻 app.py 的接口。
 *
 * 设计：本文件只做一件事——定义 window.localApi(path, opts)，
 * 其返回结构、错误文案、校验规则与 Python 后端保持一致。
 * index.html 的 api() 在检测到它存在时会直接转交给它，
 * 因此电脑版（有 Python 服务）完全不受影响，两边共用同一份界面代码。
 *
 * 与后端唯一的行为差异：虚拟自动流水（定投/固定支出）在此按日历实时派生，
 * 同样不落库，保证「配置版本 + 日历」重算的幂等性。
 */
(function () {
  'use strict';

  var DB_NAME = 'jizhang';
  var DB_VER = 2;
  var MAX_AMOUNT = 1e12;
  var STORES = ['accounts', 'transactions', 'dca', 'fixed', 'skips', 'meta'];

  var ACCOUNT_TYPES = { deposit: 1, bank: 1, bankwealth: 1, fixed: 1, stock: 1, fund: 1, other: 1, liability: 1 };
  var DAILY_TYPES = { deposit: 1, bank: 1 };
  var HOLD_TYPES = { fixed: 1, stock: 1, fund: 1, other: 1, bankwealth: 1 };
  var PARENT_TYPES = { deposit: 1, bank: 1 };
  var WEALTH_TYPE = 'bankwealth';
  var TX_TYPES = { expense: 1, income: 1, transfer: 1, adjust: 1 };
  var FIXED_CATS = {
    '餐饮': 1, '买菜食材': 1, '交通': 1, '爱车养车': 1, '购物': 1, '日用百货': 1, '服饰美妆': 1,
    '居住': 1, '生活缴费': 1, '通讯': 1, '娱乐': 1, '订阅会员': 1, '运动健身': 1, '旅游住宿': 1,
    '医疗': 1, '教育': 1, '宠物': 1, '母婴育儿': 1, '人情': 1, '保险': 1, '手续费': 1, '其他': 1
  };
  var RULE_CYCLES = { daily: 1, weekday: 1, weekly: 1, monthly: 1, quarterly: 1, yearly: 1 };
  var MAX_DAYS = 20000;

  /* ---------- 基础工具 ---------- */

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function ymd(y, m, d) { return y + '-' + pad(m) + '-' + pad(d); }
  function todayStr() {
    var d = new Date();
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  /* 日期统一换算成「自 1970 起的整数天」，避开夏令时与跨时区误差 */
  function dayNum(s) {
    var p = String(s).split('-');
    return Date.UTC(+p[0], +p[1] - 1, +p[2]) / 86400000;
  }
  function numDay(n) {
    var d = new Date(n * 86400000);
    return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  function clip(v, n) { return String(v == null ? '' : v).trim().slice(0, n); }

  function checkDate(v) {
    var s = String(v == null ? '' : v).trim();
    if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(s)) throw new Error('日期格式应为 YYYY-MM-DD');
    var p = s.split('-');
    var d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2]));
    if (d.getUTCFullYear() !== +p[0] || d.getUTCMonth() !== +p[1] - 1 || d.getUTCDate() !== +p[2]) {
      throw new Error('日期格式应为 YYYY-MM-DD');
    }
    return ymd(+p[0], +p[1], +p[2]);
  }

  function checkAmount(v, allowNegative) {
    var a = Number(v);
    if (!isFinite(a)) throw new Error('金额必须是数字');
    if (Math.abs(a) > MAX_AMOUNT) throw new Error('金额超出允许范围');
    if (!validMoney(a)) throw new Error('金额最多保留两位小数');
    if (!allowNegative && a <= 0) throw new Error('金额必须大于 0');
    if (allowNegative && a === 0) throw new Error('差额过小，无需调整');
    return a;
  }

  function newId() {
    var buf = new Uint8Array(6);
    (window.crypto || window.msCrypto).getRandomValues(buf);
    var s = '';
    for (var i = 0; i < buf.length; i++) s += ('0' + buf[i].toString(16)).slice(-2);
    return s;
  }

  function normalizeType(t) { return t === 'cash' ? 'deposit' : t; }

  /* ---------- IndexedDB ---------- */

  var db = null;
  var opening = null;

  function openDb() {
    if (opening) return opening;
    opening = new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error('此浏览器不支持本地数据库，请换用 Safari 或 Chrome'));
        return;
      }
      var req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains('accounts')) d.createObjectStore('accounts', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('transactions')) d.createObjectStore('transactions', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('dca')) d.createObjectStore('dca', { keyPath: 'id', autoIncrement: true });
        if (!d.objectStoreNames.contains('fixed')) d.createObjectStore('fixed', { keyPath: 'id', autoIncrement: true });
        /* 已删除的单笔自动支出：key = ruleId + '|' + date，派生时跳过 */
        if (!d.objectStoreNames.contains('skips')) d.createObjectStore('skips', { keyPath: 'k' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'k' });
      };
      req.onsuccess = function () { db = req.result; resolve(db); };
      req.onerror = function () {
        var e = req.error;
        if (e && e.name === 'QuotaExceededError') {
          reject(new Error('存储空间不足'));
        } else {
          reject(new Error('本地数据库打开失败：' + (e && e.message ? e.message : '未知原因')));
        }
      };
      req.onblocked = function () { reject(new Error('本地数据库被其他标签页占用，请关闭其他页面后重试')); };
    });
    return opening;
  }

  function ready() { return db ? Promise.resolve(db) : openDb(); }

  function readAll(store) {
    return ready().then(function () {
      return new Promise(function (resolve, reject) {
        var q = db.transaction(store, 'readonly').objectStore(store).getAll();
        q.onsuccess = function () { resolve(q.result || []); };
        q.onerror = function () { reject(q.error || new Error('读取失败')); };
      });
    });
  }

  var LEDGER_STORES = STORES.filter(function(name){ return name !== 'meta'; });

  /* 合并预览和最终覆盖使用相同顺序的原始记录，旧版本页面的写入也能识别。 */
  function readLedgerRows(tx, names, done){
    var rows = [], remaining = names.length;
    names.forEach(function(name, i){
      var req = tx.objectStore(name).getAll();
      req.onsuccess = function(){
        rows[i] = req.result;
        if (--remaining === 0) done(rows);
      };
    });
  }

  function loadLedgerRows(names){
    names = names || LEDGER_STORES;
    return ready().then(function(){
      return new Promise(function(resolve, reject){
        var tx = db.transaction(names.concat('meta'), 'readonly');
        var rev = tx.objectStore('meta').get('revision');
        tx.onabort = function(){ reject(tx.error || new Error('读取账本失败')); };
        readLedgerRows(tx, names, function(rows){
          rows.revision = rev.result && rev.result.value || '';
          resolve(rows);
        });
      });
    });
  }

  /* 版本标记与数据一起提交，事务中止时也一起回滚。 */
  function ledgerWrite(names){
    var tx = db.transaction(names.concat('meta'), 'readwrite');
    var meta = tx.objectStore('meta');
    tx.previous = meta.get('revision');
    tx.revision = newId();
    tx.previous.onsuccess = function(){
      if (tx.previous.result) seq = Math.max(seq, tx.previous.result.seq || 0);
      meta.put({k:'revision', value:tx.revision, seq:seq});
    };
    return tx;
  }

  /* 比对实际参与计算的表，兼容仍在运行的旧页面。 */
  function updateRows(names, prepare, retries){
    return loadLedgerRows(names).then(function(rows){
      var base = JSON.stringify(rows);
      return prepare(rows, function(ops){ return write(ops, base, names); });
    }).catch(function(err){
      if (retries && err.code === 'STALE_MERGE') return updateRows(names, prepare, retries - 1);
      throw err;
    });
  }

  function write(ops, expectedBase, checked) {
    return ready().then(function () {
      return new Promise(function (resolve, reject) {
        var touched = {};
        ops.forEach(function (op) { touched[op.store] = 1; });
        var names = Object.keys(touched);
        if (expectedBase !== undefined){
          checked = checked || LEDGER_STORES;
          names = Array.from(new Set(names.concat(checked)));
        }
        var t = ledgerWrite(names);
        var last = null, failure;
        function applyOps(){
          try {
            ops.forEach(function (op) {
              var s = t.objectStore(op.store);
              if (op.op === 'put') last = s.put(op.value);
              else if (op.op === 'add') last = s.add(op.value);
              else if (op.op === 'del') last = s.delete(op.key);
              else if (op.op === 'clear') last = s.clear();
            });
          } catch(e){ failure = e; t.abort(); }
        }
        if (expectedBase === undefined) applyOps();
        else readLedgerRows(t, checked, function(rows){
          if (JSON.stringify(rows) === expectedBase) { applyOps(); return; }
          failure = new Error('本机账本已变化，请刷新后重新确认');
          failure.code = 'STALE_MERGE';
          t.abort();
        });
        t.oncomplete = function () { resolve(last ? last.result : null); };
        t.onabort = function () { reject(failure || t.error || new Error('保存被中止')); };
      });
    });
  }

  /* 插入序号：保证列表顺序与插入先后一致（IndexedDB 默认按主键排序，不可靠） */
  var seq = 0;
  function nextSeq() { seq += 1; return seq; }

  function bumpSeq(rows) {
    rows.forEach(function (r) {
      if (r && typeof r._seq === 'number' && r._seq > seq) seq = r._seq;
    });
  }

  /* ---------- 虚拟自动流水：定投 + 每日固定支出 ----------
   * 与 app.py 的 _expand_versions / auto_virtual 一一对应：
   * 按生效区间展开「一条规则」的配置版本，起始日到「今天」全覆盖，
   * 该规则一天至多一笔，配置变更当日按新版本算一次。
   * 固定支出按 ruleId 分组，每条规则各展开一次，同一天可以有多笔。
   * 不写库，每次读取重算。 */
  function versionStart(raw, first, stop) {
    var parsed = dayNum(raw);
    if (numDay(parsed) === raw) return parsed;
    /* 旧日期沿用与 ISO 日期文本比较的生效边界。 */
    while (first < stop) {
      var mid = Math.floor((first + stop) / 2);
      if (numDay(mid) < raw) first = mid + 1;
      else stop = mid;
    }
    return first;
  }

  function normCycle(cfg) {
    var c = clip(cfg.cycle, 16);
    if (RULE_CYCLES[c]) return c;
    if (+cfg.monthlyDay || 0) return 'monthly';
    return cfg.weekdaysOnly ? 'weekday' : 'daily';
  }

  function appendVersions(out, versions, asOf, build) {
    if (!versions.length) return;
    var end = dayNum(asOf);
    var anchor = dayNum(versions[0].effectiveFrom);
    var windowStart = Math.max(anchor, end - MAX_DAYS);
    if (!isFinite(anchor) || !isFinite(windowStart) || !isFinite(end) || anchor > end || windowStart > end) return;
    var starts = versions.map(function (v) { return versionStart(v.effectiveFrom, windowStart, end + 1); });
    starts.push(end + 1);
    versions.forEach(function (cfg, i) {
      if (!cfg.enabled || !(cfg.amount > 0)) return;
      var first = Math.max(starts[i], windowStart);
      var stop = Math.min(starts[i + 1], end + 1);
      var endRaw = clip(cfg.endDate || cfg.end_date, 20);
      if (endRaw) {
        var endLim = dayNum(endRaw);
        if (isFinite(endLim)) stop = Math.min(stop, endLim + 1);
      }
      if (first >= stop) return;
      function append(day) {
        var item = build(cfg, numDay(day));
        if (item) out.push(item);
      }
      eachRuleDay(cfg, normCycle(cfg), anchor, first, stop, append);
    });
  }

  function buildAuto(dcaVersions, fixedVersions, accounts, asOf, skips) {
    var valid = {};
    accounts.forEach(function (a) { valid[a.id] = 1; });
    var dcaDefaultNotes = { weekly: '每周定投', monthly: '每月定投', quarterly: '每季定投', yearly: '每年定投' };
    var fixedDefaultNotes = { weekly: '每周固定支出', monthly: '每月固定支出', quarterly: '每季固定支出', yearly: '每年固定支出' };

    var txs = [];
    var dcaGroups = {}, dcaOrder = [];
    dcaVersions.forEach(function (v) {
      var rid = v.ruleId || 'dca';
      if (!dcaGroups[rid]) { dcaGroups[rid] = []; dcaOrder.push(rid); }
      dcaGroups[rid].push(v);
    });
    dcaOrder.sort();
    dcaOrder.forEach(function (rid) {
      var vs = dcaGroups[rid].slice().sort(function (a, b) {
        if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
        return (a.id || 0) - (b.id || 0);
      });
      appendVersions(txs, vs, asOf, function (cur, iso) {
        if (!valid[cur.fromId] || !valid[cur.toId] || cur.fromId === cur.toId) return null;
        var cyc = normCycle(cur);
        var note = clip(cur.note, 40) || dcaDefaultNotes[cyc] || '每日定投';
        return {
          date: iso, type: 'transfer', accountId: cur.fromId, toAccountId: cur.toId,
          category: '', amount: cur.amount, note: note, auto: true, autoKind: 'dca',
          ruleId: rid
        };
      });
    });

    var groups = {}, order = [];
    fixedVersions.forEach(function (v) {
      var rid = v.ruleId || 'default';
      if (!groups[rid]) { groups[rid] = []; order.push(rid); }
      groups[rid].push(v);
    });
    order.sort();
    order.forEach(function (rid) {
      var vs = groups[rid].slice().sort(function (a, b) {
        if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
        return (a.id || 0) - (b.id || 0);
      });
      appendVersions(txs, vs, asOf, function (cur, iso) {
        if (!valid[cur.accountId]) return null;
        var cyc = normCycle(cur);
        var note = clip(cur.note, 40) || fixedDefaultNotes[cyc] || '每日固定支出';
        return {
          date: iso, type: 'expense', accountId: cur.accountId, toAccountId: '',
          category: cur.category, amount: cur.amount,
          note: note,
          auto: true, autoKind: 'fixed', ruleId: rid,
          reimbursable: !!cur.reimbursable
        };
      });
    });

    /* 手动删掉的单笔自动流水：按 (ruleId, date) 排除，定投与固定支出同口径；
       与 jz/derive.py 的 auto_virtual 对齐 */
    if (skips && skips.length) {
      var skip = {};
      skips.forEach(function (s) { skip[(s.ruleId || 'default') + '|' + s.date] = 1; });
      txs = txs.filter(function (t) {
        return !skip[(t.ruleId || 'default') + '|' + t.date];
      });
    }
    txs.sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return a.autoKind < b.autoKind ? -1 : (a.autoKind > b.autoKind ? 1 : 0);
    });
    return txs;
  }

  /* ---------- 组装一份完整数据 ---------- */

  function snapshot(asOf, forMerge) {
    return loadLedgerRows().then(function (r) {
      var baseline = forMerge ? JSON.stringify(r) : null;
      var accounts = r[0].sort(function (a, b) { return (a._seq || 0) - (b._seq || 0); });
      accounts.forEach(function (a) { a.archived = !!a.archived; });
      var txs = r[1].sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return (a._seq || 0) - (b._seq || 0);
      });
      r[2].forEach(function (v) {
        if (!v.ruleId) v.ruleId = 'dca';
        v.monthlyDay = +v.monthlyDay || 0;
        v.cycle = v.cycle || '';
        v.note = v.note || '';
      });
      var dca = r[2].sort(function (a, b) {
        if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
        if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
        return a.id - b.id;
      });
      r[3].forEach(function (v) {
        if (!v.ruleId) v.ruleId = 'default';
        v.monthlyDay = +v.monthlyDay || 0;
        v.cycle = v.cycle || '';
        v.note = v.note || '';
        v.endDate = v.endDate || '';
      });
      var fixed = r[3].sort(function (a, b) {
        if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
        if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
        return a.id - b.id;
      });
      var skips = r[4].map(function (s) {
        return { ruleId: s.ruleId || 'default', date: s.date };
      }).sort(function (a, b) {
        if (a.date !== b.date) return a.date < b.date ? -1 : 1;
        return a.ruleId < b.ruleId ? -1 : (a.ruleId > b.ruleId ? 1 : 0);
      });
      bumpSeq(accounts);
      bumpSeq(txs);
      var data = {
        accounts: accounts, transactions: txs, dca: dca, fixed: fixed,
        autoTransactions: buildAuto(dca, fixed, accounts, asOf || todayStr(), skips),
        skips: skips
      };
      Object.defineProperty(data, '_revision', {value:r.revision || ''});
      return forMerge ? {data:data, baseline:baseline} : data;
    });
  }

  /* ---------- 余额（含虚拟流水，与后端 account_balance 同口径） ---------- */

  function balanceOf(accounts, txs, virtuals, aid, asOf) {
    var acc = null;
    for (var i = 0; i < accounts.length; i++) if (accounts[i].id === aid) { acc = accounts[i]; break; }
    if (!acc) throw new Error('账户不存在');
    var bal = !acc.initial_date || acc.initial_date <= asOf ? Number(acc.initial_balance) || 0 : 0;
    function apply(t){
      if (t.date > asOf) return;
      var a = Number(t.amount) || 0;
      if (t.type === 'transfer'){
        if (t.accountId === aid) bal += transferBalanceDelta(acc, -a);
        if (t.toAccountId === aid) bal += transferBalanceDelta(acc, a);
      } else if (t.accountId === aid){
        if (t.type === 'income' || t.type === 'adjust') bal += a;
        else if (t.type === 'expense') bal -= a;
      }
    }
    txs.forEach(apply);
    virtuals.forEach(apply);
    return Math.round(bal * 100) / 100;
  }

  /* ---------- 写接口 ---------- */

  function addAccount(d) {
    var name = clip(d.name, 50);
    if (!name) throw new Error('账户名称不能为空');
    var typ = normalizeType(d.type || 'other');
    if (!ACCOUNT_TYPES[typ]) typ = 'other';
    var bal = Number(d.initial_balance || 0);
    if (!isFinite(bal) || Math.abs(bal) > MAX_AMOUNT) throw new Error('初始余额超出允许范围');
    if (!validMoney(bal)) throw new Error('初始余额最多两位小数');
    var idate = d.initial_date ? checkDate(d.initial_date) : todayStr();
    var row = {
      id: newId(), name: name, type: typ, initial_balance: bal, initial_date: idate,
      note: clip(d.note, 100), parentAccountId: '', _seq: nextSeq(),
      created_at: new Date().toISOString()
    };
    return write([{ op: 'put', store: 'accounts', value: row }]).then(function () { return row; });
  }

  function updateAccount(aid, d) {
    return updateRows(['accounts'], function(r, commit){
      var rows = r[0];
      var cur = null;
      for (var i = 0; i < rows.length; i++) if (rows[i].id === aid) { cur = rows[i]; break; }
      if (!cur) throw new Error('账户不存在');
      var next = Object.assign({}, cur);
      if ('name' in d) {
        var name = clip(d.name, 50);
        if (!name) throw new Error('账户名称不能为空');
        next.name = name;
      }
      if ('type' in d) {
        var typ = normalizeType(d.type);
        if (!ACCOUNT_TYPES[typ]) throw new Error('账户类型无效');
        next.type = typ;
      }
      if ('initial_balance' in d) {
        var bal = Number(d.initial_balance || 0);
        if (!isFinite(bal) || Math.abs(bal) > MAX_AMOUNT) throw new Error('初始余额超出允许范围');
        if (!validMoney(bal)) throw new Error('初始余额最多两位小数');
        next.initial_balance = bal;
      }
      if ('initial_date' in d) next.initial_date = checkDate(d.initial_date);
      if ('note' in d) next.note = clip(d.note, 100);
      if ('archived' in d) next.archived = !!d.archived;
      if (next.type !== WEALTH_TYPE) next.parentAccountId = '';
      return commit([{ op: 'put', store: 'accounts', value: next }]).then(function () { return { ok: true }; });
    }, 2);
  }

  function deleteAccount(aid, expectedRevision) {
    return updateRows(['transactions', 'accounts', 'dca', 'fixed', 'skips'], function(r, commit){
      if (expectedRevision != null && r.revision !== expectedRevision){
        throw new Error('账本已变化，请刷新后重新查看删除影响');
      }
      var txs = r[0], accounts = r[1], dca = r[2], fixed = r[3], skips = r[4];
      if (!accounts.some(function (a) { return a.id === aid; })) throw new Error('账户不存在');
      var ops = [];
      txs.forEach(function (t) {
        if (t.accountId === aid || t.toAccountId === aid) ops.push({ op: 'del', store: 'transactions', key: t.id });
      });
      accounts.forEach(function (a) {
        if (a.parentAccountId === aid) {
          ops.push({ op: 'put', store: 'accounts', value: Object.assign({}, a, { parentAccountId: '' }) });
        }
      });
      /* 多条定投按规则：哪条引用了该账户就整条删 */
      var deadDca = {};
      dca.forEach(function (v) { if (v.fromId === aid || v.toId === aid) deadDca[v.ruleId || 'dca'] = 1; });
      dca.forEach(function (v) {
        if (deadDca[v.ruleId || 'dca']) ops.push({ op: 'del', store: 'dca', key: v.id });
      });
      skips.forEach(function (s) {
        if (deadDca[s.ruleId || 'default']) ops.push({ op: 'del', store: 'skips', key: s.k });
      });
      /* 固定支出按规则：哪条规则引用了该账户就整条删，避免留下悬空配置 */
      var dead = {};
      fixed.forEach(function (v) { if (v.accountId === aid) dead[v.ruleId || 'default'] = 1; });
      fixed.forEach(function (v) {
        if (dead[v.ruleId || 'default']) ops.push({ op: 'del', store: 'fixed', key: v.id });
      });
      skips.forEach(function (s) {
        if (dead[s.ruleId || 'default']) ops.push({ op: 'del', store: 'skips', key: s.k });
      });
      ops.push({ op: 'del', store: 'accounts', key: aid });
      return commit(ops).then(function () { return { ok: true }; });
    });
  }

  function transactionRow(d, cur, accounts) {
    var typ = cur ? cur.type : (d.type || 'expense');
    if (!TX_TYPES[typ]) throw new Error('记录类型无效');
    var aid = clip(d.account_id, 40);
    var toAid = typ === 'transfer' ? clip(d.to_account_id, 40) : '';
    var legacy = !aid && cur && cur.type === 'expense' && !cur.accountId;
    if (!legacy && !canPostToAccount(accounts.get(aid), typ, cur && cur.accountId))
      throw new Error('请选择可用于这笔流水的账户');
    if (typ === 'transfer'){
      if (aid === toAid) throw new Error('转出与转入不能是同一个账户');
      if (!canPostToAccount(accounts.get(toAid), typ, cur && cur.toAccountId))
        throw new Error('请选择可用的转入账户');
    }
    var hasCategory = typ === 'income' || typ === 'expense';
    var category = clip(d.category, 20);
    if (!category && (!cur || cur.category)) category = '其他';
    var row = Object.assign({}, cur || {id:newId(), _seq:nextSeq(), created_at:new Date().toISOString()}, {
      date:checkDate(d.date), type:typ, accountId:aid, toAccountId:toAid,
      amount:checkAmount(d.amount, typ === 'adjust'), category:hasCategory ? category : '',
      note:clip(d.note, 60), reimbursable:hasCategory && !!d.reimbursable
    });
    if (legacy) row.legacyUnassigned = true;
    else delete row.legacyUnassigned;
    if (cur && Array.isArray(d.removeBillSources)){
      row.billSources = billSources(cur.billSources).filter(function(s){ return !d.removeBillSources.includes(s.id); });
    }
    return row;
  }

  function saveTransaction(d, tid) {
    var notified = '';
    try { notified = window.localStorage.getItem('jz_ledger_revision') || ''; } catch(e){}
    return ready().then(function () {
      return new Promise(function(resolve, reject){
        var tx = ledgerWrite(['accounts', 'transactions']);
        var ledger = tx.objectStore('transactions'), accounts = tx.objectStore('accounts');
        var current = tid ? ledger.get(tid) : null;
        var accountIds = [clip(d.account_id, 40), clip(d.to_account_id, 40)].filter(Boolean);
        var rows = new Map(), failure, saved;
        function save(){
          try {
            if (current && !current.result) throw new Error('记录不存在');
            saved = transactionRow(d, current && current.result, rows);
            if (tid) ledger.put(saved);
            else {
              ledger.add(saved);
              tx.objectStore('meta').put({k:'revision', value:tx.revision, seq:seq});
            }
          } catch(e){ failure = e; tx.abort(); }
        }
        /* 同一事务的请求按排队顺序完成；最后一个读取完成时再验证并写入。 */
        if (accountIds.length){
          accountIds.forEach(function(id, index){
            var request = accounts.get(id);
            request.onsuccess = function(){
              rows.set(id, request.result);
              if (index === accountIds.length - 1) save();
            };
          });
        } else if (current) current.onsuccess = save;
        else save();
        tx.oncomplete = function(){
          if (!tid) Object.defineProperty(saved, '_delta', {value:{
            before:tx.previous.result && tx.previous.result.value || '', after:tx.revision, notified:notified
          }});
          resolve(saved);
        };
        tx.onabort = function(){ reject(failure || tx.error || new Error('流水保存失败')); };
      });
    });
  }

  function addTransactionBatch(d, importBill) {
    if (typeof d.batch_id !== 'string' || !/^[a-f0-9]{32}$/.test(d.batch_id)) throw new Error('记账批次无效');
    if (!Array.isArray(d.items) || !d.items.length || d.items.length > 100) throw new Error('一次可以记 1 至 100 笔流水');
    var prefix = 'b' + d.batch_id + '-';
    var types = importBill ? ['expense','income','transfer'] : ['expense'];
    var rows = d.items.map(function (item, i) {
      var type = item && item.type;
      if (item && !importBill && type === undefined) type = 'expense';
      if (!types.includes(type)){
        throw new Error(importBill ? '记录类型无效' : '一句话拆账只支持支出');
      }
      var amount = checkAmount(item.amount);
      if (amount <= 0) throw new Error('金额至少为 0.01 元');
      var transfer = type === 'transfer';
      return {id: prefix + i, type: type, date: checkDate(item.date), accountId: clip(item.account_id, 40),
        toAccountId: transfer ? clip(item.to_account_id, 40) : '', amount: amount,
        category: transfer ? '' : (clip(item.category, 20) || '其他'), note: clip(item.note, 60),
        reimbursable: !transfer && !!item.reimbursable};
    });
    return ready().then(function () {
      return new Promise(function (resolve, reject) {
        var tx = ledgerWrite(['accounts', 'transactions']);
        var ledger = tx.objectStore('transactions'), failure;
        var accounts = tx.objectStore('accounts').getAll();
        var previous = ledger.getAll(IDBKeyRange.bound(prefix, prefix + '~'));
        previous.onsuccess = function () {
          try {
            if (previous.result.length) {
              var byId = new Map(previous.result.map(function (r) { return [r.id, r]; }));
              if (byId.size !== rows.length || !rows.every(function (r) {
                var old = byId.get(r.id);
                return old && Object.keys(r).every(function (k) { return old[k] === r[k]; });
              })) throw new Error('此批次已保存，记录已有变化，请核对流水');
              return;
            }
            var byAccount = new Map(accounts.result.map(function (a) { return [a.id, a]; }));
            rows.forEach(function (r) {
              if (!canPostToAccount(byAccount.get(r.accountId), r.type)) throw new Error('账户已停用或不可用于该流水');
              if (r.type === 'transfer'){
                if (r.accountId === r.toAccountId) throw new Error('转出与转入不能是同一个账户');
                if (!canPostToAccount(byAccount.get(r.toAccountId), r.type)) throw new Error('请选择可用的转入账户');
              }
              ledger.add(Object.assign({_seq: nextSeq(), created_at: new Date().toISOString()}, r));
            });
          } catch (e) { failure = e; tx.abort(); }
        };
        tx.oncomplete = function () { resolve({count: rows.length}); };
        tx.onabort = function () { reject(failure || tx.error || new Error('批量记账失败')); };
      });
    });
  }

  function commitBillImport(d) {
    if (typeof d.batch_id !== 'string' || !/^[a-f0-9]{32}$/.test(d.batch_id)) throw new Error('记账批次无效');
    if (!Array.isArray(d.actions) || !d.actions.length || d.actions.length > 100){
      throw new Error('一次可以记 1 至 100 笔流水');
    }
    var keys = new Set();
    var prepared = d.actions.map(function(a){
      var source = a && billSource(a.source), scope = a && a.match;
      if (!source || !scope || !['expense','income','transfer'].includes(scope.type)){
        throw new Error('账单来源或流水类型无效');
      }
      if (keys.has(source.id)) throw new Error('同一截图流水只能提交一次');
      keys.add(source.id);
      source.batch = d.batch_id;
      var amount = checkAmount(scope.amount);
      if (amount <= 0) throw new Error('金额至少为 0.01 元');
      return {action:a, source:source, date:checkDate(scope.date), type:scope.type, amount:amount};
    });
    var linked = prepared.filter(function(p){ return p.action.target || p.action.targetSource; }).length;
    return ready().then(function(){
      return new Promise(function(resolve,reject){
        var tx = ledgerWrite(['accounts','transactions']);
        var ledger = tx.objectStore('transactions'), failure;
        var accounts = tx.objectStore('accounts').getAll(), previous = ledger.getAll();
        var result = {count:prepared.length - linked, linked:linked};
        previous.onsuccess = function(){
          try {
            var index = billImportIndex(previous.result), existing = index.recorded;
            var byId = new Map(), resolved = new Map(), linkedAccounts = new Map();
            previous.result.forEach(function(r){ byId.set(r.id, r); });
            if (prepared.every(function(p){
              var batches = existing.get(p.source.id);
              return batches && batches.length === 1 && batches[0] === d.batch_id;
            })) return;
            var conflicts = prepared.filter(function(p){
              var scope = billImportScope(index, p.date, p.type, p.amount, p.source);
              return existing.has(p.source.id) ||
                JSON.stringify(billImportSnapshot(scope)) !== JSON.stringify(p.action.seen) ||
                (p.action.target && !scope.some(function(r){ return r.id === p.action.target; }));
            }).map(function(p){ return p.source.id; });
            if (conflicts.length){ result = {conflicts:conflicts}; return; }

            var byAccount = new Map(accounts.result.map(function(a){ return [a.id,a]; }));
            prepared.forEach(function(p,i){
              var a = p.action, target = a.target, row;
              if (a.targetSource){
                target = resolved.get(a.targetSource);
                if (!target) throw new Error('关联的预览流水需要先保存');
              }
              if (target){
                row = byId.get(target);
                if (!row || row.type !== p.type || Math.round(row.amount * 100) !== Math.round(p.amount * 100)){
                  throw new Error('关联流水的金额或方向不一致');
                }
                var aid = clip(a.targetAccount, 40) || row.accountId;
                if (linkedAccounts.has(target) && linkedAccounts.get(target) !== aid){
                  throw new Error('同笔关联选择了不同扣款账户，请重新核对');
                }
                linkedAccounts.set(target,aid);
                if (aid !== row.accountId){
                  if (row.type === 'transfer') throw new Error('请在转账记录中修改转出账户');
                  if (!canPostToAccount(byAccount.get(aid), row.type)) throw new Error('账户已停用或不可用于该流水');
                  row.accountId = aid;
                  delete row.legacyUnassigned;
                }
                row.billSources = billSources((row.billSources || []).concat(p.source));
                ledger.put(row);
              } else {
                if (!a.item || a.item.type !== p.type) throw new Error('记录类型无效');
                row = transactionRow(a.item, null, byAccount);
                if (row.date !== p.date || row.amount !== p.amount) throw new Error('预览中的金额或日期已变化');
                row.id = 'b' + d.batch_id + '-' + i;
                row.billSources = [p.source];
                ledger.add(row);
                byId.set(row.id, row);
              }
              resolved.set(p.source.id, row.id);
            });
          } catch(e){ failure = e; tx.abort(); }
        };
        tx.oncomplete = function(){ resolve(result); };
        tx.onabort = function(){ reject(failure || tx.error || new Error('账单保存失败')); };
      });
    });
  }

  var lastDeletedTx = null;
  function deleteTransaction(tid) {
    return ready().then(function () {
      return new Promise(function(resolve, reject){
        var tx = ledgerWrite(['transactions']), store = tx.objectStore('transactions');
        var get = store.get(tid);
        get.onsuccess = function(){ if (get.result) store.delete(tid); };
        tx.onabort = function(){ reject(tx.error || new Error('删除失败')); };
        tx.oncomplete = function(){
          if (!get.result){ reject(new Error('记录不存在')); return; }
          lastDeletedTx = get.result;
          resolve({ok:true});
        };
      });
    });
  }

  function restoreDeletedTx(id) {
    var row = lastDeletedTx;
    if (!row || row.id !== id) throw new Error('没有可撤销的这笔流水');
    return ready().then(function(){
      return new Promise(function(resolve, reject){
        var tx = ledgerWrite(['accounts','transactions']), failure;
        var accounts = tx.objectStore('accounts').getAllKeys();
        accounts.onsuccess = function(){
          var ids = new Set(accounts.result);
          if ((row.accountId && !ids.has(row.accountId)) || (row.toAccountId && !ids.has(row.toAccountId))){
            failure = new Error('关联账户已删除，无法还原流水'); tx.abort(); return;
          }
          tx.objectStore('transactions').add(row);
        };
        tx.onabort = function(){ reject(failure || tx.error || new Error('还原失败')); };
        tx.oncomplete = function(){
          if (row === lastDeletedTx) lastDeletedTx = null;
          resolve({id:id});
        };
      });
    });
  }

  function revalue(d) {
    var aid = clip(d.account_id, 40);
    var date = checkDate(d.date || todayStr());
    if (date > todayStr()) date = todayStr();
    var target = Number(d.value);
    if (!isFinite(target) || Math.abs(target) > MAX_AMOUNT) throw new Error('市值超出允许范围');
    if (!validMoney(target)) throw new Error('市值最多保留两位小数');

    var valuationId = d.valuationId || '';
    if (valuationId && !/^val-[a-f0-9]{32}$/.test(valuationId)) throw new Error('估值编号无效');
    function attempt(remaining){
      return snapshot(date, true).then(function (view) {
        var snap = view.data;
        var curBal = balanceOf(snap.accounts, snap.transactions, snap.autoTransactions, aid, date);
        var delta = (Math.round(target * 100) - Math.round(curBal * 100)) / 100;
        if (valuationId && snap.transactions.some(function(t){ return t.id === valuationId; })){
          if (delta) throw new Error('该期估值已记录，余额已变化，请刷新后核对');
          return { changed:false, balance:curBal, delta:0 };
        }
        if (d.expectedBalance !== undefined && Math.round(d.expectedBalance * 100) !== Math.round(curBal * 100)){
          throw new Error('账户余额已变化，请刷新后重新估值');
        }
        if (Math.abs(delta) > MAX_AMOUNT) throw new Error('调整差额超出允许范围');
        if (Math.abs(delta) < 0.005) return { changed: false, balance: curBal, delta: 0 };
        var row = {
          id: valuationId || newId(), date: date, type: 'adjust', accountId: aid, toAccountId: '',
          category: '', amount: delta, note: clip(d.note, 60) || '市值变动',
          _seq: nextSeq(), created_at: new Date().toISOString()
        };
        return write([{ op: 'add', store: 'transactions', value: row }], view.baseline)
          .then(function () { return { changed: true, balance: target, delta: delta }; });
      }).catch(function(err){
        if (remaining && err.code === 'STALE_MERGE') return attempt(remaining - 1);
        throw err;
      });
    }
    return attempt(2);
  }

  /* ---------- 配置版本 ---------- */

  function saveDca(d) {
    var amount = Number(d.amount || 0);
    if (!validMoney(amount)) throw new Error('请输入有效金额，最多两位小数');
    if (!isFinite(amount) || amount < 0 || amount > MAX_AMOUNT) throw new Error('金额超出允许范围');
    var fid = clip(d.fromId || d.from_id, 40);
    var tid = clip(d.toId || d.to_id, 40);
    if (!fid || !tid || fid === tid) throw new Error('请选择不同的扣款账户与转入账户');
    var enabled = d.enabled !== false;
    var cycle = clip(d.cycle, 16);
    if (cycle && !RULE_CYCLES[cycle]) throw new Error('定投周期无效');
    var weekdays = cycle ? (cycle === 'weekday') : (d.weekdaysOnly !== undefined ? !!d.weekdaysOnly : (d.weekdays_only !== false));
    var monthlyDay = Math.floor(Number(d.monthlyDay || d.monthly_day || 0));
    if (!isFinite(monthlyDay) || monthlyDay < 0 || monthlyDay > 31) throw new Error('扣款日应为 1-31');
    var note = clip(d.note, 40);
    var endRaw = clip(d.endDate !== undefined ? d.endDate : d.end_date, 20);
    var endDate = endRaw ? checkDate(endRaw) : '';
    var rid = clip(d.ruleId || d.rule_id, 40);
    var isPeriodic = (cycle === 'weekly' || cycle === 'monthly' || cycle === 'quarterly' || cycle === 'yearly') || monthlyDay > 0;

    return updateRows(['accounts', 'dca'], function(r, commit){
      var accounts = r[0], versions = r[1];
      var types = {};
      accounts.forEach(function (a) { types[a.id] = a.type; });
      if (!DAILY_TYPES[types[fid]]) throw new Error('扣款账户需为「活期」或「银行卡」');
      if (!HOLD_TYPES[types[tid]]) throw new Error('转入账户需为长期持有类（定期/股票/基金/其他）');

      versions.forEach(function (v) { if (!v.ruleId) v.ruleId = 'dca'; });
      versions.sort(function (a, b) {
        if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
        return a.id - b.id;
      });

      var eff, same = null, exists = false, i;
      if (rid) {
        var firstEff = null, firstMd = 0;
        for (i = 0; i < versions.length; i++) {
          if (versions[i].ruleId === rid) {
            exists = true;
            if (firstEff === null || versions[i].effectiveFrom < firstEff) {
              firstEff = versions[i].effectiveFrom;
              firstMd = +versions[i].monthlyDay || 0;
            }
          }
        }
        if (!exists) throw new Error('定投规则不存在或已被删除');
        eff = todayStr();
        if (firstEff && firstEff > eff) eff = firstEff;
        if ((cycle === 'monthly' || cycle === 'quarterly' || cycle === 'yearly') && monthlyDay === 0) {
          monthlyDay = firstMd || +eff.slice(8, 10);
        }
      } else if (!versions.length || isPeriodic) {
        eff = checkDate(d.startDate || d.start_date || todayStr());
        if (eff > todayStr() && !isPeriodic) throw new Error('起始日不能晚于今天');
        if ((cycle === 'monthly' || cycle === 'quarterly' || cycle === 'yearly') && monthlyDay === 0) {
          monthlyDay = +eff.slice(8, 10);
        }
        rid = newId();
      } else {
        eff = todayStr();
        rid = newId();
      }
      for (i = versions.length - 1; i >= 0; i--) {
        if (versions[i].ruleId === rid && versions[i].effectiveFrom === eff) {
          same = versions[i]; break;
        }
      }
      var row = {
        ruleId: rid, effectiveFrom: eff, amount: amount,
        fromId: fid, toId: tid, weekdaysOnly: weekdays,
        monthlyDay: monthlyDay, cycle: cycle, note: note, enabled: enabled
      };
      if (same) row.id = same.id;
      return commit([{ op: 'put', store: 'dca', value: row }]).then(function () {
        return readAll('dca').then(function (v) {
          v.forEach(function (x) {
            if (!x.ruleId) x.ruleId = 'dca';
            x.monthlyDay = +x.monthlyDay || 0;
            x.cycle = x.cycle || '';
            x.note = x.note || '';
          });
          v.sort(function (a, b) {
            if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
            if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
            return a.id - b.id;
          });
          return { dca: v };
        });
      });
    });
  }

  /* 与 app.py save_fixed 对齐：不传 ruleId 为新增规则，
     首条或周期规则可指定起始日，之后新增每日/工作日规则一律从今天起；传 ruleId 为修改该规则。 */
  function saveFixed(d) {
    var amount = Number(d.amount || 0);
    if (!validMoney(amount)) throw new Error('请输入有效金额，最多两位小数');
    if (!isFinite(amount) || amount < 0 || amount > MAX_AMOUNT) throw new Error('金额超出允许范围');
    var aid = clip(d.accountId || d.account_id, 40);
    if (!aid) throw new Error('请选择扣款账户');
    var category = clip(d.category, 20) || '其他';
    if (!FIXED_CATS[category]) throw new Error('分类无效');
    var enabled = d.enabled !== false;
    var cycle = clip(d.cycle, 16);
    if (cycle && !RULE_CYCLES[cycle]) throw new Error('扣款周期无效');
    var weekdays = cycle ? (cycle === 'weekday') : (d.weekdaysOnly !== undefined ? !!d.weekdaysOnly : !!d.weekdays_only);
    var monthlyDay = Math.floor(Number(d.monthlyDay || d.monthly_day || 0));
    if (!isFinite(monthlyDay) || monthlyDay < 0 || monthlyDay > 31) {
      throw new Error('每月扣款日应为 1-31');
    }
    var note = clip(d.note, 40);
    var endRaw = clip(d.endDate !== undefined ? d.endDate : d.end_date, 20);
    var endDate = endRaw ? checkDate(endRaw) : '';
    var rid = clip(d.ruleId || d.rule_id, 40);
    var isPeriodic = (cycle === 'weekly' || cycle === 'monthly' || cycle === 'quarterly' || cycle === 'yearly') || monthlyDay > 0;

    return updateRows(['accounts', 'fixed'], function(r, commit){
      var accounts = r[0], versions = r[1];
      var acc = null;
      accounts.forEach(function (a) { if (a.id === aid) acc = a; });
      if (!acc || !DAILY_TYPES[acc.type]) throw new Error('扣款账户需为「活期」或「银行卡」');

      versions.forEach(function (v) { if (!v.ruleId) v.ruleId = 'default'; });
      versions.sort(function (a, b) {
        if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
        return a.id - b.id;
      });

      var eff, same = null, exists = false, i;
      if (rid) {
        var firstEff = null, firstMd = 0;
        for (i = 0; i < versions.length; i++) {
          if (versions[i].ruleId === rid) {
            exists = true;
            if (firstEff === null || versions[i].effectiveFrom < firstEff) {
              firstEff = versions[i].effectiveFrom;
              firstMd = +versions[i].monthlyDay || 0;
            }
          }
        }
        if (!exists) throw new Error('规则不存在或已被删除');
        eff = todayStr();
        /* 首次扣款日在未来的规则：改动落在首次版本上，不提前生效 */
        if (firstEff && firstEff > eff) eff = firstEff;
        if (endDate && firstEff && endDate < firstEff) throw new Error('结束日期不能早于起始日');
        if ((cycle === 'monthly' || cycle === 'quarterly' || cycle === 'yearly') && monthlyDay === 0) {
          monthlyDay = firstMd || +eff.slice(8, 10);
        }
      } else if (!versions.length || isPeriodic) {
        /* 周期规则允许指定未来的首次扣款日，到那天之前不产生支出 */
        eff = checkDate(d.startDate || d.start_date || todayStr());
        if (eff > todayStr() && !isPeriodic) throw new Error('起始日不能晚于今天');
        if ((cycle === 'monthly' || cycle === 'quarterly' || cycle === 'yearly') && monthlyDay === 0) {
          monthlyDay = +eff.slice(8, 10);
        }
        rid = !versions.length ? 'default' : newId();
        if (endDate && endDate < eff) throw new Error('结束日期不能早于起始日');
      } else {
        eff = todayStr();
        rid = newId();
        if (endDate && endDate < eff) throw new Error('结束日期不能早于起始日');
      }
      for (i = versions.length - 1; i >= 0; i--) {
        if (versions[i].ruleId === rid && versions[i].effectiveFrom === eff) {
          same = versions[i]; break;
        }
      }
      var row = {
        ruleId: rid, effectiveFrom: eff, amount: amount, accountId: aid,
        category: category, weekdaysOnly: weekdays, monthlyDay: monthlyDay,
        cycle: cycle, note: note, endDate: endDate, enabled: enabled, reimbursable: !!d.reimbursable
      };
      if (same) row.id = same.id;
      return commit([{ op: 'put', store: 'fixed', value: row }]).then(function () {
        return readAll('fixed').then(function (v) {
          v.forEach(function (x) {
            if (!x.ruleId) x.ruleId = 'default';
            x.monthlyDay = +x.monthlyDay || 0;
            x.cycle = x.cycle || '';
            x.note = x.note || '';
            x.endDate = x.endDate || '';
          });
          v.sort(function (a, b) {
            if (a.ruleId !== b.ruleId) return a.ruleId < b.ruleId ? -1 : 1;
            if (a.effectiveFrom !== b.effectiveFrom) return a.effectiveFrom < b.effectiveFrom ? -1 : 1;
            return a.id - b.id;
          });
          return { fixed: v };
        });
      });
    });
  }

  /* 删除单条定投或清空全部定投：先将截至今天已派生的定投转账固化为真实流水，避免账单与余额突变 */
  function deleteDca(ruleId) {
    var hasRule = ruleId !== undefined && ruleId !== null && String(ruleId) !== '';
    var rid = hasRule ? clip(ruleId, 40) : '';
    return updateRows(['accounts', 'dca', 'skips'], async function(r, commit){
      var accounts = r[0], dca = r[1], skips = r[2];
      var targetRids = Object.create(null);
      var ops = [];
      if (hasRule) {
        dca.forEach(function (v) {
          if ((v.ruleId || 'dca') === rid) ops.push({ op: 'del', store: 'dca', key: v.id });
        });
        if (!ops.length) throw new Error('定投规则不存在或已被删除');
        targetRids[rid] = 1;
      } else {
        dca.forEach(function (v) { targetRids[v.ruleId || 'dca'] = 1; });
        ops.push({ op: 'clear', store: 'dca' });
      }
      var virtualTxs = buildAuto(dca, [], accounts, todayStr(), skips).filter(function (t) {
        return t.autoKind === 'dca' && !!targetRids[t.ruleId || 'dca'];
      });
      // A plan/date pair identifies the same historical instalment on every device.
      var prefixes = new Map();
      await Promise.all(Object.keys(targetRids).map(async function(id){
        var hash = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(id));
        var hex = Array.from(new Uint8Array(hash).slice(0, 13), function(b){ return b.toString(16).padStart(2, '0'); }).join('');
        prefixes.set(id, 'dca-' + hex);
      }));
      var nowIso = new Date().toISOString();
      virtualTxs.forEach(function (t) {
        ops.push({
          op: 'put',
          store: 'transactions',
          value: {
            id: prefixes.get(t.ruleId) + t.date,
            sourceDcaRule: t.ruleId,
            date: t.date,
            type: 'transfer',
            accountId: t.accountId,
            toAccountId: t.toAccountId,
            category: '',
            amount: t.amount,
            note: clip(t.note, 60),
            reimbursable: false,
            _seq: nextSeq(),
            created_at: nowIso
          }
        });
      });
      skips.forEach(function (s) {
        if (targetRids[s.ruleId || 'default'] || (!hasRule && s.ruleId === 'dca')) ops.push({ op: 'del', store: 'skips', key: s.k });
      });
      return commit(ops).then(function () {
        return { ok: true, preserved: virtualTxs.length, deletedRuleIds: Object.keys(targetRids) };
      });
    });
  }

  /* 删除一条规则的全部版本，不影响其他规则 */
  function deleteFixedRule(ruleId) {
    var rid = clip(ruleId, 40);
    return updateRows(['fixed', 'skips'], function(r, commit){
      var ops = [];
      r[0].forEach(function (v) {
        if ((v.ruleId || 'default') === rid) {
          ops.push({ op: 'del', store: 'fixed', key: v.id });
        }
      });
      if (!ops.length) throw new Error('规则不存在或已被删除');
      /* 规则没了，它名下的排除记录也就没有意义了 */
      r[1].forEach(function (s) {
        if ((s.ruleId || 'default') === rid) ops.push({ op: 'del', store: 'skips', key: s.k });
      });
      return commit(ops).then(function () { return { ok: true }; });
    });
  }

  /* 删掉某一天的某笔自动流水（定投或固定支出，等同 jz 的 add_skip / delete_skip） */
  function addSkip(d) {
    d = d || {};
    var rid = clip(d.ruleId || d.rule_id, 40) || 'default';
    var ds = checkDate(d.date);
    return updateRows(['dca', 'fixed'], function(r, commit){
      var has = r[0].some(function (v) { return (v.ruleId || 'dca') === rid; }) ||
                r[1].some(function (v) { return (v.ruleId || 'default') === rid; });
      if (!has) throw new Error('规则不存在或已被删除');
      return commit([{
        op: 'put', store: 'skips',
        value: { k: rid + '|' + ds, ruleId: rid, date: ds }
      }]).then(function () { return { ok: true, ruleId: rid, date: ds }; });
    });
  }

  function removeSkip(ruleId, date) {
    var rid = clip(ruleId, 40) || 'default';
    var ds = checkDate(date);
    return write([{ op: 'del', store: 'skips', key: rid + '|' + ds }])
      .then(function () { return { ok: true }; });
  }

  function clearAll() {
    return write([
      { op: 'clear', store: 'transactions' },
      { op: 'clear', store: 'accounts' },
      { op: 'clear', store: 'dca' },
      { op: 'clear', store: 'fixed' },
      { op: 'clear', store: 'skips' }
    ]).then(function () { seq = 0; return { ok: true }; });
  }

  /* 金额归一：非有限数、超上限一律视为无效（NaN），避免 Infinity/NaN 污染余额与图表 */
  function safeMoney(v) {
    var n = Number(v == null || v === '' ? 0 : v);
    if (!isFinite(n) || Math.abs(n) > MAX_AMOUNT) return NaN;
    return Math.round(n * 100) / 100;
  }

  function importMoney(raw, label, index) {
    var amount = (typeof raw === 'number' || (typeof raw === 'string' && raw.trim())) ? safeMoney(raw) : NaN;
    if (!isFinite(amount)) invalidRow(label, index, '金额无效');
    return amount;
  }

  function convertLegacyBackup(d) {
    var latest = new Map(), net = new Map();
    var accountIds = new Set(d.accounts.map(function(a){ return a && a.id; }));
    (d.snapshots || []).forEach(function (s, i) {
      if (!s || !accountIds.has(s.accountId || s.account_id)) invalidRow('旧快照', i, '账户不存在');
      var id = s.accountId || s.account_id, date = importDate(s.date, '旧快照', i), amount = importMoney(s.value, '旧快照', i);
      if (!latest.has(id) || latest.get(id).initial_date <= date) {
        latest.set(id, {initial_balance: amount, initial_date: date});
      }
    });
    (d.flows || []).forEach(function (flow, i) {
      if (!flow || !accountIds.has(flow.accountId || flow.account_id)) invalidRow('旧资金流水', i, '账户不存在');
      var id = flow.accountId || flow.account_id, amount = importMoney(flow.amount, '旧资金流水', i);
      net.set(id, (net.get(id) || 0) + (flow.dir && flow.dir !== 'in' ? -amount : amount));
    });
    return Object.assign({}, d, {
      accounts: d.accounts.map(function (a) {
        var opening = latest.get(a.id);
        if (!opening && net.has(a.id)) opening = {initial_balance: net.get(a.id), initial_date: todayStr()};
        return Object.assign({}, a, opening);
      }),
      transactions: (d.expenses || []).map(function (e, i) {
        if (!e || typeof e !== 'object') invalidRow('历史支出', i, '格式无效');
        return {id: e.id, type: 'expense', accountId: '', date: e.date, amount: e.amount,
          category: e.category || '其他', note: e.note, legacyUnassigned: true};
      })
    });
  }

  /* 导入：与 replace_all 同语义——整体替换，不是合并。
   * 清空与写入放在同一个事务里：中途任何一步失败，整个事务回滚，原数据原样保留。 */
  function invalidRow(label, index, field) {
    throw new Error(label + '第 ' + (index + 1) + ' 条：' + field);
  }
  function importDate(raw, label, index) {
    try { return checkDate(raw); } catch (e) { invalidRow(label, index, '日期无效'); }
  }

  function prepareBackup(d) {
    var collections = ['transactions', 'snapshots', 'flows', 'expenses', 'dca', 'fixed', 'skips'];
    if (!d || !Array.isArray(d.accounts) ||
        !['transactions', 'snapshots', 'flows', 'expenses'].some(function (k) { return k in d; }) ||
        collections.some(function (k) { return k in d && !Array.isArray(d[k]); })) {
      throw new Error('无法识别账本备份格式');
    }
    if (!d.transactions) d = convertLegacyBackup(d);
    var accounts = d.accounts, txs = d.transactions;
    // 直接调用导入接口时同样先验证，避免 put 静默覆盖相同主键。
    [accounts, txs].forEach(function(rows, group){
      var seen = new Map();
      rows.forEach(function(row, i){
        var id = clip(row && row.id, 40);
        if (!id) return;
        if (seen.has(id)) throw new Error((group ? '流水' : '账户') + '第 ' + seen.get(id) + ' 条和第 ' + (i + 1) + ' 条编号重复，请修正备份后重试');
        seen.set(id, i + 1);
      });
    });
    var ids = Object.create(null);
    var parents = new Map();
    var accOps = [];
    var order = 0;

    accounts.forEach(function (a, i) {
      if (!a || typeof a !== 'object') invalidRow('账户', i, '格式无效');
      var oldId = clip(a.id, 40);
      var aid = oldId || newId();
      if (ids[aid]) aid = newId();
      var typ = normalizeType(a.type);
      if (typ && !Object.hasOwn(ACCOUNT_TYPES, typ)) invalidRow('账户', i, '类型无效');
      if (!typ) typ = 'other';
      ids[aid] = typ;
      if (typ === WEALTH_TYPE) parents.set(aid, clip(a.parentAccountId || a.parent_account_id, 40));
      var bal = a.initial_balance == null ? 0 : importMoney(a.initial_balance, '账户', i);
      var idate = a.initial_date ? importDate(a.initial_date, '账户', i) : '';
      accOps.push({
        op: 'put', store: 'accounts', value: {
          id: aid, name: clip(a.name, 50) || '未命名账户', type: typ,
          initial_balance: bal, initial_date: idate,
          note: clip(a.note, 100), parentAccountId: '', archived: !!a.archived, _seq: ++order,
          created_at: new Date().toISOString()
        }
      });
    });

    accOps.forEach(function (op) {
      var parent = parents.get(op.value.id);
      if (parent && PARENT_TYPES[ids[parent]]) op.value.parentAccountId = parent;
    });

    var txOps = [];
    txs.forEach(function (t, i) {
      if (!t || typeof t !== 'object' || !Object.hasOwn(TX_TYPES, t.type)) invalidRow('流水', i, '记录类型无效');
      var aid = t.accountId || t.account_id || '';
      var toAid = t.toAccountId || t.to_account_id || '';
      var legacyExpense = t.type === 'expense' && !aid && t.legacyUnassigned === true;
      if (!ids[aid] && !legacyExpense) invalidRow('流水', i, '账户不存在');
      if (t.type === 'transfer') {
        if (!toAid || !ids[toAid] || toAid === aid) invalidRow('流水', i, '转入账户无效');
      } else {
        toAid = '';
      }
      var amt = importMoney(t.amount, '流水', i);
      if (!validMoney(Number(t.amount)) || (t.type === 'adjust' ? amt === 0 : amt <= 0)) invalidRow('流水', i, '金额无效（' + (t.date || '未知日期') + '，请核对到分）');
      var date = importDate(t.date, '流水', i);
      txOps.push({
        op: 'put', store: 'transactions', value: {
          id: clip(t.id, 40) || newId(), date: date, type: t.type, accountId: aid,
          toAccountId: toAid, category: clip(t.category, 20), amount: amt,
          note: clip(t.note, 60),
          reimbursable: (t.type === 'expense' || t.type === 'income') && !!t.reimbursable,
          _seq: ++order, created_at: new Date().toISOString()
        }
      });
      if (t.type === 'transfer' && t.sourceDcaRule && /^dca-[0-9a-f]{26}\d{4}-\d\d-\d\d$/.test(t.id)){
        txOps[txOps.length - 1].value.sourceDcaRule = clip(t.sourceDcaRule, 40);
      }
      if (legacyExpense) txOps[txOps.length - 1].value.legacyUnassigned = true;
      if (Array.isArray(t.billSources) && t.billSources.length){
        txOps[txOps.length - 1].value.billSources = billSources(t.billSources);
      }
    });

    /* 配置版本一并恢复：换手机搬家时定投/固定支出不该丢 */
    var cfgOps = [];
    (Array.isArray(d.dca) ? d.dca : []).forEach(function (v, i) {
      if (!v || typeof v !== 'object') invalidRow('定投', i, '规则格式无效');
      var f = v.fromId || v.from_id, t = v.toId || v.to_id;
      if (!ids[f] || !ids[t] || f === t) invalidRow('定投', i, '转账账户无效');
      var amt = importMoney(v.amount, '定投', i);
      if (amt < 0) invalidRow('定投', i, '金额无效');
      var eff = importDate(v.effectiveFrom || v.effective_from, '定投', i);
      var rid = clip(v.ruleId || v.rule_id, 40) || 'dca';
      var cyc = clip(v.cycle, 16);
      if (cyc && !Object.hasOwn(RULE_CYCLES, cyc)) invalidRow('定投', i, '周期无效');
      var md = Math.floor(Number(v.monthlyDay || v.monthly_day || 0));
      if (!isFinite(md) || md < 0 || md > 31) invalidRow('定投', i, '扣款日无效');
      cfgOps.push({
        op: 'put', store: 'dca', value: {
          ruleId: rid, effectiveFrom: eff, amount: amt, fromId: f, toId: t,
          weekdaysOnly: v.weekdaysOnly !== false, monthlyDay: md,
          cycle: cyc, note: clip(v.note, 40), enabled: v.enabled !== false
        }
      });
    });
    (Array.isArray(d.fixed) ? d.fixed : []).forEach(function (v, i) {
      if (!v || typeof v !== 'object') invalidRow('固定支出', i, '规则格式无效');
      var aid = v.accountId || v.account_id;
      if (!ids[aid]) invalidRow('固定支出', i, '扣款账户不存在');
      var amt = importMoney(v.amount, '固定支出', i);
      if (amt < 0) invalidRow('固定支出', i, '金额无效');
      var eff = importDate(v.effectiveFrom || v.effective_from, '固定支出', i);
      var cat = clip(v.category, 20) || '其他';
      if (!FIXED_CATS[cat]) cat = '其他';
      /* 旧备份没有 ruleId / monthlyDay，整条版本链归入默认的每日规则 */
      var rid = clip(v.ruleId || v.rule_id, 40) || 'default';
      var cyc = clip(v.cycle, 16);
      if (cyc && !Object.hasOwn(RULE_CYCLES, cyc)) invalidRow('固定支出', i, '周期无效');
      var md = Math.floor(Number(v.monthlyDay || v.monthly_day || 0));
      if (!isFinite(md) || md < 0 || md > 31) invalidRow('固定支出', i, '扣款日无效');
      var endDate = '';
      var endRaw = clip(v.endDate || v.end_date, 20);
      if (endRaw) endDate = importDate(endRaw, '固定支出', i);
      cfgOps.push({
        op: 'put', store: 'fixed', value: {
          ruleId: rid, effectiveFrom: eff, amount: amt, accountId: aid, category: cat,
          weekdaysOnly: v.weekdaysOnly === true, monthlyDay: md,
          cycle: cyc, note: clip(v.note, 40), endDate: endDate,
          enabled: v.enabled !== false, reimbursable: !!v.reimbursable
        }
      });
    });

    /* 已删除的自动支出也随备份一起搬家，否则换设备后删掉的那几笔会「复活」 */
    var skipOps = [];
    (Array.isArray(d.skips) ? d.skips : []).forEach(function (s, i) {
      if (!s || typeof s !== 'object') invalidRow('跳过记录', i, '格式无效');
      var rid = clip(s.ruleId || s.rule_id, 40) || 'default';
      var ds = importDate(s.date, '跳过记录', i);
      skipOps.push({
        op: 'put', store: 'skips', value: { k: rid + '|' + ds, ruleId: rid, date: ds }
      });
    });

    return {ops:accOps.concat(txOps, cfgOps, skipOps), accounts:accOps.length, transactions:txOps.length, order:order};
  }

  // 在合账比较及外键清理前使用与写库相同的解析器。补齐缺失编号，避免旧备份在比较时丢行。
  window.prepareLedgerBackup = function(data){
    var parsed = prepareBackup(data);
    if (!data.transactions) return data;
    var normalized = Object.assign({}, data, {accounts:[], transactions:[], dca:[], fixed:[], skips:[]});
    parsed.ops.forEach(function(op){ normalized[op.store].push(op.value); });
    return normalized;
  };

  function replaceAll(d, expectedBase) {
    var parsed = prepareBackup(d);
    var clears = LEDGER_STORES.map(function (n) {
      return { op: 'clear', store: n };
    });
    return write(clears.concat(parsed.ops), expectedBase).then(function () {
      seq = parsed.order;
      return { accounts: parsed.accounts, transactions: parsed.transactions };
    });
  }

  /* ---------- 路由 ---------- */

  function route(path, opts) {
    opts = opts || {};
    var method = String(opts.method || 'GET').toUpperCase();
    var body = opts.body || {};
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    var parts = path.split('?')[0].split('/').filter(Boolean);

    if (method === 'GET' && path.split('?')[0] === '/api/data') return snapshot();

    if (method === 'POST' && path.split('?')[0] === '/api/accounts') return addAccount(body);
    if (method === 'POST' && path.split('?')[0] === '/api/transactions') return saveTransaction(body);
    if (method === 'POST' && path === '/api/transactions/restore') return restoreDeletedTx(body.id);
    if (method === 'POST' && path.split('?')[0] === '/api/transactions/batch') return addTransactionBatch(body, false);
    if (method === 'POST' && path.split('?')[0] === '/api/transactions/import-batch'){
      return Object.hasOwn(body, 'actions') ? commitBillImport(body) : addTransactionBatch(body, true);
    }
    if (method === 'POST' && path.split('?')[0] === '/api/revalue') return revalue(body);
    if (method === 'POST' && path.split('?')[0] === '/api/import') return replaceAll(body, opts.expectedBase);
    if (method === 'POST' && path.split('?')[0] === '/api/clear') return clearAll();
    if (method === 'POST' && path.split('?')[0] === '/api/dca') return saveDca(body);
    if (method === 'POST' && path.split('?')[0] === '/api/fixed') return saveFixed(body);
    if (method === 'POST' && path.split('?')[0] === '/api/skips') return addSkip(body);

    if (method === 'PUT' && parts.length === 3 && parts[1] === 'accounts') {
      return updateAccount(parts[2], body);
    }
    if (method === 'PUT' && parts.length === 3 && parts[1] === 'transactions') {
      return saveTransaction(body, parts[2]);
    }
    if (method === 'DELETE' && parts.length === 3 && parts[1] === 'accounts') {
      return deleteAccount(parts[2], opts.expectedRevision);
    }
    if (method === 'DELETE' && parts.length === 3 && parts[1] === 'transactions') {
      return deleteTransaction(parts[2]);
    }
    if (method === 'DELETE' && parts.length === 4 && parts[1] === 'skips') {
      return removeSkip(decodeURIComponent(parts[2]), parts[3]);
    }
    if (method === 'DELETE' && parts.length === 3 && parts[1] === 'dca') {
      return deleteDca(parts[2]);
    }
    if (method === 'DELETE' && parts.length === 2 && parts[1] === 'dca') {
      return deleteDca();
    }
    if (method === 'DELETE' && parts.length === 3 && parts[1] === 'fixed') {
      return deleteFixedRule(parts[2]);
    }
    if (method === 'DELETE' && parts.length === 2 && parts[1] === 'fixed') {
      return write([{ op: 'clear', store: 'fixed' }]).then(function () { return { ok: true }; });
    }

    return Promise.reject(new Error('接口不存在'));
  }

  window.localApi = function (path, opts) {
    return Promise.resolve().then(function () { return route(path, opts); }).then(function(result){
      if (opts && String(opts.method || 'GET').toUpperCase() !== 'GET'){
        if (path === '/api/import' || path === '/api/clear') lastDeletedTx = null;
        try { window.localStorage.setItem('jz_ledger_revision', result && result._delta ? result._delta.after : newId()); } catch(e){}
      }
      return result;
    });
  };

  /* 供导出/导入面板使用 */
  window.localDb = {
    snapshot: snapshot,
    replaceAll: replaceAll,
    clearAll: clearAll,
    today: todayStr
  };
})();
