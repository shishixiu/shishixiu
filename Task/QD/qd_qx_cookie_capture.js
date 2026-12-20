/******************************
 * 起点读书 Cookie 捕获 → 青龙 config.sh（Quantumult X 重写脚本）
 *
 * 触发：QX [rewrite_local] 的 `url script-response-body`
 *       拦截 https://h5.if.qidian.com/argus/api/v1/user/getlogininfo
 * 动作：从请求头 Cookie 里取出完整起点 cookie（16 字段），
 *       再用响应体确认这次是已登录态（Result=0 且 Data.UserId 存在），
 *       写入青龙 config.sh 的 QDREADER_COOKIE。
 * 放行：原响应原样返回（$done({})），不改请求、不改响应。
 *
 * 为什么挂在 getlogininfo（对齐 Yuheng0101/X 的 qdreader.qx.snippet）：
 *   · H5 活动页每次打开都会调它，带的是 App 的完整登录 cookie；
 *   · 响应里直接有 UserId / Guid —— 既是登录态判据，也是 JSON 多账号的 key。
 *
 * 青龙侧 QDREADER_COOKIE 两种形态都认：
 *   · JSON 对象 {"<UserId>":"<cookie>",...} → 按 UserId 更新/新增，保留其它账号；
 *   · 纯 cookie 串 → 整串替换。
 *
 * 青龙配置不单独起一份：直接读你已有的独立「青龙面板」BoxJS 设置（qinglong app）的四个键
 *   MT_QL_HOST / MT_QL_CLIENT_ID / MT_QL_CLIENT_SECRET / MT_QL_FILE ——
 *   美团、起点在同一个青龙服务端上，这份设置填一次，两边通用。
 *   不装 BoxJS 也可以写单键 JSON：$prefs.setValueForKey(JSON.stringify({
 *     QL_HOST:'http://<你的青龙地址>:5700',
 *     QL_CLIENT_ID:'xxx', QL_CLIENT_SECRET:'xxx'
 *   }), 'qd_cfg');
 *
 * Node 自测（模拟 QX + mock 青龙，不碰真实面板）：
 *   node qd_qx_cookie_capture.js --selftest
 ******************************/

/** 只认这一个接口；QD_ALLOW 可以把它改得更严，但不能放宽到别的域（规则本身也卡着） */
var DEFAULT_ALLOW = '^https?://h5\\.if\\.qidian\\.com/argus/api/v1/user/getlogininfo';

var CFG = {
  QL_HOST: '',
  QL_CLIENT_ID: '',
  QL_CLIENT_SECRET: '',
  FILE: 'config.sh',
  /** 写入的变量名，默认 QDREADER_COOKIE；要写别的变量名才改 */
  VAR: 'QDREADER_COOKIE',
  DRY_RUN: false,
  /** config.sh 原文下限（防读到半截就回写）。默认模板本身就有 1KB+，这里取 500 */
  MIN_LEN: 500,
  /** 补丁后整文件长度变化上限。cookie 约 1.1KB，首次追加约 +1.15KB，留足余量 */
  MAX_DELTA: 4000,
  /**
   * 不做「已同步就跳过」——每次抓到都同步一遍（值相同只是一次读，patchVar 幂等不写）。
   * 只保留两个纯工程性保护：
   *   · INFLIGHT_SEC：同一批并发请求只放一个实例进流程，防止多个实例同时整文件读写 235KB。
   *   · FAIL_BACKOFF：失败后 60s 内不重试，避免异常时狂打青龙。
   */
  INFLIGHT_SEC: 10,
  FAIL_BACKOFF: 60,
  /** 通知里显示完整 cmfuToken（默认 false = 只显示指纹，防锁屏泄露） */
  NOTIFY_FULL: false,
  /** 是否弹系统通知（false 则只写日志） */
  NOTIFY: true,
  ALLOW: DEFAULT_ALLOW
};

var PREF_CFG = 'qd_cfg';          // 单键 JSON 兜底配置（不装 BoxJS 时用）
var PREF_LAST = 'qd_last_sync';   // {tok: 指纹, ts: 秒, ok: 上次结果} —— 仅用于并发/失败保护
// BoxJS 面板字段（值与 qdreader_boxjs.json 里的 settings[].id 一一对应）
// ★ 青龙四要素读你已有的「青龙面板」BoxJS 设置（MT_QL_* 四键），不另起一份
var BJ = {
  HOST: 'MT_QL_HOST',
  ID: 'MT_QL_CLIENT_ID',
  SECRET: 'MT_QL_CLIENT_SECRET',
  FILE: 'MT_QL_FILE',
  VAR: 'QD_VAR',
  NOTIFY: 'QD_NOTIFY',
  NOTIFY_FULL: 'QD_NOTIFY_FULL',
  ALLOW: 'QD_ALLOW',
  COOKIE: 'QD_LAST_COOKIE',
  USERID: 'QD_LAST_USERID',
  GUID: 'QD_LAST_GUID',
  RESULT: 'QD_LAST_RESULT',
  TS: 'QD_LAST_TS',
  STATE: 'QD_STATE'
};

// 起点 H5 登录 cookie 的 16 个字段（HAR 实测：1123 字符，含 QDH/QDHeader）
var COOKIE_FIELDS = ['uuid', 'QDH', 'QDHeader', '_csrfToken', 'appId', 'areaId', 'bar',
  'cmfuToken', 'mode', 'newstatisticUUID', 'qid', 'qidth', 'trackId', 'wal', 'ywguid', 'ywkey'];
/** 完整登录态判据：[字段, 最小长度]。长度按 HAR 实测值留了余量 */
var REQUIRED_FIELDS = [
  ['QDHeader', 40],     // 实测 164（base64 的 20 段设备指纹）
  ['cmfuToken', 20],    // 实测 250（登录 token）
  ['_csrfToken', 16],   // 实测 40
  ['ywkey', 6],         // 实测 12
  ['ywguid', 6]         // 实测 12
];

// ───────────────────────── 基础
function isNode() {
  return typeof module !== 'undefined' && !!module.exports && typeof process !== 'undefined';
}
function nowStr() {
  return fmtTs(Math.floor(Date.now() / 1000));
}
/** 本地时间格式化（不要用 toISOString，那是 UTC，会差 8 小时） */
function fmtTs(sec) {
  var d = new Date(sec * 1000);
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function log() {
  var a = [].slice.call(arguments).join(' ');
  console.log('[' + nowStr() + '] ' + a);
}
/** 掩码：只留前 8 + 后 4 */
function mask(v) {
  if (!v) return '(空)';
  v = String(v);
  if (v.length <= 12) return v.slice(0, 4) + '…';
  return v.slice(0, 8) + '…' + v.slice(-4);
}
function jparse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}
/** BoxJS 的 boolean 可能落成 true/false，也可能落成 "true"/"false"/1/0 */
function isTrue(v) {
  if (v === null || v === undefined || v === '') return false;
  return !(v === false || v === 'false' || v === '0' || v === 0);
}

// ───────────────────────── HTTP 抽象
function request(opt) {
  if (isNode()) return nodeRequest(opt);
  return new Promise(function (resolve, reject) {
    $task.fetch({
      url: opt.url,
      method: opt.method || 'GET',
      headers: opt.headers || {},
      body: opt.body
    }).then(function (r) {
      resolve({ status: r.statusCode, body: r.body });
    }, function (e) { reject(e); });
  });
}

function nodeRequest(opt) {
  return new Promise(function (resolve, reject) {
    var u = new URL(opt.url);
    var mod = u.protocol === 'https:' ? require('https') : require('http');
    var body = opt.body;
    var headers = Object.assign({}, opt.headers || {});
    if (body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    var r = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: opt.method || 'GET',
      headers: headers
    }, function (res) {
      var buf = [];
      res.on('data', function (c) { buf.push(c); });
      res.on('end', function () {
        resolve({ status: res.statusCode, body: Buffer.concat(buf).toString('utf8') });
      });
    });
    r.on('error', reject);
    r.setTimeout(30000, function () { r.destroy(new Error('timeout 30s')); });
    if (body) r.write(body);
    r.end();
  });
}

// ───────────────────────── 青龙 API
function qlBase() {
  var h = CFG.QL_HOST;
  return h.charAt(h.length - 1) === '/' ? h.slice(0, -1) : h;
}

async function qlToken() {
  var url = qlBase() + '/open/auth/token?client_id=' + encodeURIComponent(CFG.QL_CLIENT_ID) +
    '&client_secret=' + encodeURIComponent(CFG.QL_CLIENT_SECRET);
  var r = await request({ url: url, method: 'GET' });
  var j = jparse(r.body);
  if (!j || j.code !== 200 || !j.data || !j.data.token) {
    throw new Error('取青龙 token 失败：HTTP ' + r.status + ' / ' + String(r.body).slice(0, 160));
  }
  log('青龙 token 获取成功 ' + mask(j.data.token));
  return j.data.token;
}

async function qlGetFile(tok, name) {
  var url = qlBase() + '/open/configs/detail?path=' + encodeURIComponent(name);
  var r = await request({ url: url, method: 'GET', headers: { Authorization: 'Bearer ' + tok } });
  var j = jparse(r.body);
  if (!j || j.code !== 200 || typeof j.data !== 'string') {
    throw new Error('读取 ' + name + ' 失败：HTTP ' + r.status + ' / ' + String(r.body).slice(0, 160));
  }
  return j.data;
}

async function qlSaveFile(tok, name, content) {
  var r = await request({
    url: qlBase() + '/open/configs/save',
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: name, content: content })
  });
  var j = jparse(r.body);
  if (!j || j.code !== 200) {
    throw new Error('保存 ' + name + ' 失败：HTTP ' + r.status + ' / ' + String(r.body).slice(0, 200));
  }
  return true;
}

// ───────────────────────── Cookie 解析 / 判据
/** 与 qdh.js 的 cookieValue 同口径：按第一个 '=' 切，值不做 decodeURIComponent（%2b 是 QDHeader 的一部分） */
function cookieValue(cookie, name) {
  var parts = String(cookie || '').split(';');
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i];
    var j = p.indexOf('=');
    if (j > 0 && p.slice(0, j).trim() === name) return p.slice(j + 1).trim();
  }
  return '';
}

function parseCookie(cookie) {
  var map = {};
  var parts = String(cookie || '').split(';');
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i];
    var j = p.indexOf('=');
    if (j <= 0) continue;
    var k = p.slice(0, j).trim();
    if (k) map[k] = p.slice(j + 1).trim();
  }
  return map;
}

/** 完整性检查：缺关键字段 ⇒ 不是完整登录态（多半是未登录/降级页面），放行 */
function checkCookie(cookie) {
  var map = parseCookie(cookie);
  var missing = [];
  for (var i = 0; i < REQUIRED_FIELDS.length; i++) {
    var k = REQUIRED_FIELDS[i][0], min = REQUIRED_FIELDS[i][1];
    if (!map[k] || String(map[k]).length < min) missing.push(k);
  }
  return { ok: missing.length === 0, missing: missing, map: map };
}

/** 大小写不敏感取请求头（QX 的 headers 可能是 Cookie / cookie） */
function getHeader(headers, name) {
  if (!headers) return '';
  var low = String(name).toLowerCase();
  for (var k in headers) {
    if (Object.prototype.hasOwnProperty.call(headers, k) && String(k).toLowerCase() === low) {
      var v = headers[k];
      return Array.isArray(v) ? v.join('; ') : String(v);
    }
  }
  return '';
}

/** 并发/退避指纹：cmfuToken 前 16 + 后 8（登录 token 不变 = 同一个号同一份凭据） */
function cookieFp(cookie) {
  var ct = cookieValue(cookie, 'cmfuToken');
  if (ct) return ct.slice(0, 16) + ct.slice(-8);
  return String(cookie).slice(0, 16) + String(cookie).slice(-8);
}

/**
 * 解析 getlogininfo 响应。实测形状：
 *   {"Data":{"Guid":"800010000001","Time":"1700000000000","UserId":"10000001"},"Message":"","Result":"0"}
 * 数字 0 和字符串 "0" 都算成功（与 daily.js 的 ZERO 集合同口径）。
 */
function parseLoginInfo(body) {
  var j = jparse(body);
  if (!j || typeof j !== 'object') return { ok: false, why: '响应不是 JSON' };
  var r = j.Result;
  if (!(r === 0 || r === '0')) return { ok: false, why: 'Result=' + String(r).slice(0, 20) };
  var d = j.Data || {};
  var uid = d.UserId !== null && d.UserId !== undefined ? String(d.UserId).trim() : '';
  if (!/^\d{4,}$/.test(uid)) return { ok: false, why: 'Data.UserId 缺失或非数字' };
  var guid = d.Guid !== null && d.Guid !== undefined ? String(d.Guid).trim() : '';
  return { ok: true, userId: uid, guid: guid };
}

// ───────────────────────── 目标值构造（JSON 多账号 / 纯串）
/**
 * 根据 config.sh 里 QDREADER_COOKIE 的现有值，算出新值。
 *   · 现有值是 JSON 对象（值全是字符串）：
 *       ① 有同 UserId 的 key → 更新它
 *       ② 有某个 value 的 cmfuToken 与抓到的相同 → 更新那个 key
 *       ③ 只有 1 个 key（key 可能是自定义名）→ 更新它
 *       ④ 否则新增 [UserId] 键，保留其它账号
 *   · 其它（纯串 / 空 / 非对象）→ 整串替换
 * 返回 { value, mode }
 */
function buildNextValue(originVal, cookie, userId) {
  var o = jparse(originVal);
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    var keys = Object.keys(o);
    var allStr = keys.length > 0 && keys.every(function (k) { return typeof o[k] === 'string'; });
    if (allStr) {
      var out = {};
      for (var i = 0; i < keys.length; i++) out[keys[i]] = o[keys[i]];
      if (userId && Object.prototype.hasOwnProperty.call(out, userId)) {
        out[userId] = cookie;
        return { value: JSON.stringify(out), mode: 'json:update-uid' };
      }
      var ct = cookieValue(cookie, 'cmfuToken');
      if (ct) {
        for (var j = 0; j < keys.length; j++) {
          if (cookieValue(out[keys[j]], 'cmfuToken') === ct) {
            out[keys[j]] = cookie;
            return { value: JSON.stringify(out), mode: 'json:update-token' };
          }
        }
      }
      if (keys.length === 1) {
        out[keys[0]] = cookie;
        return { value: JSON.stringify(out), mode: 'json:update-single' };
      }
      if (userId) {
        out[userId] = cookie;
        return { value: JSON.stringify(out), mode: 'json:add' };
      }
      return { value: cookie, mode: 'plain:fallback' };
    }
  }
  return { value: cookie, mode: 'plain' };
}

// ───────────────────────── 行级替换
function escShell(v) {
  return "'" + String(v).replace(/'/g, "'\\''") + "'";
}

/**
 * found = 命中行数（含值已相同的行）；hits = 真正变化的行。
 * 值已相同 ⇒ found>0 且 hits=[] ⇒ 幂等，绝不追加。
 */
function patchVar(text, key, value) {
  var eol = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  var lines = text.split(/\r?\n/);
  var re = new RegExp('^([ \\t]*(?:export[ \\t]+)?' + key + '[ \\t]*=)(.*)$');
  var hits = [];
  var found = 0;
  for (var i = 0; i < lines.length; i++) {
    var m = lines[i].match(re);
    if (!m) continue;
    found++;
    var nv = m[1] + escShell(value);
    if (lines[i] === nv) continue;
    hits.push({ no: i + 1, old: lines[i], new: nv });
    lines[i] = nv;
  }
  return { text: lines.join(eol), hits: hits, found: found, eol: eol };
}

function appendVar(text, key, value) {
  var eol = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  var t = text;
  if (t.charAt(t.length - 1) !== '\n') t += eol;
  var line = 'export ' + key + '=' + escShell(value);
  return { text: t + line + eol, hits: [{ no: t.split(/\r?\n/).length, old: '(不存在)', new: line }] };
}

function lineDiff(a, b) {
  var la = a.split(/\r?\n/), lb = b.split(/\r?\n/);
  // ★ 末尾空元素（文件以换行结尾时 split 会多出一个 '') 不代表内容差异，两侧都去掉
  if (la.length && la[la.length - 1] === '') la.pop();
  if (lb.length && lb[lb.length - 1] === '') lb.pop();
  var out = [];
  var n = Math.max(la.length, lb.length);
  for (var i = 0; i < n; i++) {
    if (la[i] !== lb[i]) out.push({ no: i + 1, before: la[i], after: lb[i] });
  }
  return out;
}

/** 取行里 '...' 的值并还原 '\'' 转义；无引号则取 = 后面原文 */
function extractVal(line) {
  if (!line) return '';
  var m = String(line).match(/=\s*'((?:[^']|'\\'')*)'\s*$/);
  if (m) return m[1].replace(/'\\''/g, "'");
  return String(line).replace(/^[^=]*=/, '');
}

/** 找 config.sh 里某变量的当前值（同名多行取最后一行，shell 后者覆盖前者） */
function findVarValue(text, key) {
  var lines = String(text).split(/\r?\n/);
  var re = new RegExp('^[ \\t]*(?:export[ \\t]+)?' + key + '[ \\t]*=(.*)$');
  var res = { found: 0, value: '', lineNo: 0 };
  for (var i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      res.found++;
      res.value = extractVal(lines[i]);
      res.lineNo = i + 1;
    }
  }
  return res;
}

// ───────────────────────── 主流程：写 config.sh
async function syncQD(creds) {
  creds = creds || {};
  var cookie = creds.cookie || CFG.COOKIE || '';
  var userId = creds.userId ? String(creds.userId) : '';
  var dry = creds.dryRun === undefined ? CFG.DRY_RUN : !!creds.dryRun;

  if (!CFG.QL_HOST || !CFG.QL_CLIENT_ID || !CFG.QL_CLIENT_SECRET) {
    throw new Error('缺青龙三要素：请在 BoxJS 面板填「青龙地址 / Client ID / Client Secret」');
  }
  if (!cookie) throw new Error('缺 cookie');
  var chk = checkCookie(cookie);
  if (!chk.ok) throw new Error('cookie 不完整，缺：' + chk.missing.join(' / '));
  if (cookie.length < 300) {
    log('⚠ cookie 只有 ' + cookie.length + ' 字符（实测完整值约 1100），确认没抓错字段');
  }
  if (!userId) log('⚠ 没有 UserId：JSON 多账号时只能按 cmfuToken 匹配，匹配不到会回落整串替换');

  var tok = await qlToken();
  var origin = await qlGetFile(tok, CFG.FILE);
  log('读到 ' + CFG.FILE + '：' + origin.length + ' 字节');

  if (origin.length < CFG.MIN_LEN) {
    throw new Error('⛔ 原文仅 ' + origin.length + ' 字节（< ' + CFG.MIN_LEN + '）⇒ 疑似读取异常，中止，未写入');
  }

  var curVal = findVarValue(origin, CFG.VAR);
  var next = buildNextValue(curVal.value, cookie, userId);
  var p = patchVar(origin, CFG.VAR, next.value);
  var cur = p.text;
  var hits = p.hits;
  if (p.found === 0) {
    var ap = appendVar(origin, CFG.VAR, next.value);
    cur = ap.text;
    hits = [{ no: ap.hits[0].no, old: '(不存在)', new: ap.hits[0].new }];
    log('  ' + CFG.VAR + ' 在文件中不存在 ⇒ 追加到末尾');
  }

  if (hits.length === 0) {
    log('✅ 值已与 ' + CFG.FILE + ' 一致，无需写入（幂等跳过）');
    return { ok: true, changed: false, rolledBack: false, detail: '无变化', mode: next.mode };
  }

  var delta = Math.abs(cur.length - origin.length);
  if (delta > CFG.MAX_DELTA) {
    throw new Error('⛔ 补丁后长度变化 ' + delta + ' 字节（> ' + CFG.MAX_DELTA + '）⇒ 中止，未写入');
  }

  // ★★ 写入前不变量：除目标行外，任何一行都不许变。
  var pre = lineDiff(origin, cur);
  if (pre.length !== hits.length) {
    throw new Error('⛔ 补丁波及 ' + pre.length + ' 行（预期 ' + hits.length + ' 行）⇒ 中止，未写入。'
      + '多半是读取到不完整内容或并发写入，请重试');
  }

  log('待写入 ' + hits.length + ' 处（' + next.mode + '）：');
  for (var j = 0; j < hits.length; j++) {
    log('  L' + hits[j].no + ' ' + CFG.VAR + '：' + mask(extractVal(hits[j].old)) +
      ' → ' + mask(extractVal(hits[j].new)));
  }

  if (dry) {
    log('🔍 --dry-run：未写入。');
    return { ok: true, changed: true, rolledBack: false, detail: 'dry-run', hits: hits, mode: next.mode };
  }

  await qlSaveFile(tok, CFG.FILE, cur);
  log('已提交保存，回读校验…');

  var back = await qlGetFile(tok, CFG.FILE);
  if (back !== cur) {
    log('❌ 回读与提交内容不一致 ⇒ 立即回滚');
    var d = lineDiff(cur, back);
    for (var q = 0; q < Math.min(d.length, 5); q++) {
      log('  L' + d[q].no + ' 期望=' + String(d[q].before).slice(0, 60) +
        ' 实际=' + String(d[q].after).slice(0, 60));
    }
    await qlSaveFile(tok, CFG.FILE, origin);
    var back2 = await qlGetFile(tok, CFG.FILE);
    var ok2 = back2 === origin;
    log(ok2 ? '✅ 已回滚到原文（逐字节一致）' : '⛔ 回滚后仍不一致！请手工用备份恢复');
    return { ok: false, changed: true, rolledBack: true, detail: ok2 ? '已回滚' : '回滚失败', mode: next.mode };
  }

  var dd = lineDiff(origin, back);
  if (dd.length !== hits.length) {
    log('⚠ 变化行数 ' + dd.length + ' ≠ 预期 ' + hits.length + '，请人工复核');
  } else {
    log('✅ 写入成功，仅 ' + dd.length + ' 行变化，逐字节校验通过');
  }
  return { ok: true, changed: true, rolledBack: false, detail: '已写入 ' + dd.length + ' 行', mode: next.mode };
}

// ───────────────────────── 配置装载
function prefsGet(k) {
  if (typeof $prefs === 'undefined') return null;
  return $prefs.valueForKey(k);
}
function prefsSet(k, v) {
  if (typeof $prefs === 'undefined') return;
  $prefs.setValueForKey(v, k);
}

function loadCfg() {
  // ① BoxJS 面板：青龙四要素读你已有的「青龙面板」设置（MT_QL_* 四键），同一青龙填一次通用
  var bjHost = prefsGet(BJ.HOST);
  var bjId = prefsGet(BJ.ID);
  var bjSec = prefsGet(BJ.SECRET);
  if (bjHost) CFG.QL_HOST = String(bjHost).trim();
  if (bjId) CFG.QL_CLIENT_ID = String(bjId).trim();
  if (bjSec) CFG.QL_CLIENT_SECRET = String(bjSec).trim();
  var bjFile = prefsGet(BJ.FILE);
  if (bjFile) CFG.FILE = String(bjFile).trim();
  var bjVar = prefsGet(BJ.VAR);
  if (bjVar && /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(bjVar).trim())) CFG.VAR = String(bjVar).trim();
  var bjAllow = prefsGet(BJ.ALLOW);
  if (bjAllow) CFG.ALLOW = String(bjAllow).trim();
  var bjNotify = prefsGet(BJ.NOTIFY);
  if (bjNotify !== null && bjNotify !== undefined && bjNotify !== '') {
    CFG.NOTIFY = isTrue(bjNotify);
  }
  var bjFull = prefsGet(BJ.NOTIFY_FULL);
  if (bjFull !== null && bjFull !== undefined && bjFull !== '') {
    CFG.NOTIFY_FULL = isTrue(bjFull);
  }
  if (bjHost || bjId || bjSec) CFG._SRC = 'BoxJS 面板';

  // ② 单键 JSON 兜底（不装 BoxJS 时用）
  var raw = prefsGet(PREF_CFG);
  if (raw) {
    var j = jparse(raw);
    if (j) {
      CFG.QL_HOST = CFG.QL_HOST || j.QL_HOST || j.host || '';
      CFG.QL_CLIENT_ID = CFG.QL_CLIENT_ID || j.QL_CLIENT_ID || j.client_id || '';
      CFG.QL_CLIENT_SECRET = CFG.QL_CLIENT_SECRET || j.QL_CLIENT_SECRET || j.client_secret || '';
      CFG.FILE = j.FILE || CFG.FILE;
      if (j.VAR && /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(j.VAR))) CFG.VAR = String(j.VAR);
      if (j.ALLOW) CFG.ALLOW = j.ALLOW;
    } else {
      log('⚠ $prefs["' + PREF_CFG + '"] 不是合法 JSON');
    }
  }

  // ③ Node 环境变量
  if (isNode()) {
    CFG.QL_HOST = process.env.QL_HOST || CFG.QL_HOST;
    CFG.QL_CLIENT_ID = process.env.QL_CLIENT_ID || CFG.QL_CLIENT_ID;
    CFG.QL_CLIENT_SECRET = process.env.QL_CLIENT_SECRET || CFG.QL_CLIENT_SECRET;
    CFG.FILE = process.env.QL_FILE || CFG.FILE;
    CFG.VAR = process.env.QD_VAR || CFG.VAR;
  }
}

/** 懒装载：onResponse 自己保证配置就绪，不依赖调用方先跑 main() */
var CFG_LOADED = false;
function ensureCfg() {
  if (!CFG_LOADED) { loadCfg(); CFG_LOADED = true; }
}

function saveState() {
  try {
    var saved = prefsGet(BJ.COOKIE);
    var j = jparse(prefsGet(PREF_LAST) || '');
    var when = (j && j.ts) ? '｜' + fmtTs(Number(j.ts)) : '';
    if (saved) {
      prefsSet(BJ.STATE, '已同步 ' + mask(saved) + when + '（删掉上面 cookie 即重置）');
    } else {
      prefsSet(BJ.STATE, '无已同步记录（下次抓取会处理）');
    }
  } catch (e) { /* ignore */ }
}

/** 把「抓到的数据」写回 BoxJS 面板（只有同步成功才更新展示字段） */
function saveDisplay(c, detail, ok) {
  try {
    if (ok && c && c.cookie) {
      prefsSet(BJ.COOKIE, c.cookie);
      prefsSet(BJ.USERID, c.userId || '');
      prefsSet(BJ.GUID, c.guid || '');
    }
    prefsSet(BJ.RESULT, detail || '');
    prefsSet(BJ.TS, nowStr());
    saveState();
  } catch (e) { /* 面板写入失败不影响同步 */ }
}

// ───────────────────────── 并发 / 失败退避
function skipReason(fp) {
  var j = jparse(prefsGet(PREF_LAST) || '');
  if (!j || j.tok !== fp) return null;
  var age = Math.floor(Date.now() / 1000) - (Number(j.ts) || 0);
  if (j.ok === false && age < CFG.FAIL_BACKOFF) return 'fail:' + (CFG.FAIL_BACKOFF - age);
  if (age < CFG.INFLIGHT_SEC) return 'inflight:' + (CFG.INFLIGHT_SEC - age);
  return null;
}
function markTry(fp, ok) {
  prefsSet(PREF_LAST, JSON.stringify({ tok: fp, ts: Math.floor(Date.now() / 1000), ok: !!ok }));
}

// ───────────────────────── QX 入口（script-response-body）
async function onResponse(req, resp) {
  ensureCfg();

  // ★ 入口心跳：只要这行出现，就说明「脚本确实被执行了」
  var url = req && req.url ? String(req.url) : '';
  if (url) log('[入口] ' + url.slice(0, 90));

  // ★ 白名单：只处理 getlogininfo
  var allowRe;
  try {
    allowRe = new RegExp(CFG.ALLOW);
  } catch (e) {
    log('⚠ QD_ALLOW 不是合法正则（' + CFG.ALLOW + '），回落默认规则');
    allowRe = new RegExp(DEFAULT_ALLOW);
  }
  if (!url || !allowRe.test(url)) {
    log('未命中抓取范围，跳过：' + url.slice(0, 90));
    return { hit: false, skip: 'not-target' };
  }

  // ① 请求头 Cookie（QX response 脚本里 $request 也可读）
  var cookie = getHeader(req.headers, 'cookie').trim();
  if (!cookie) {
    log('请求里没有 Cookie，跳过');
    return { hit: false, skip: 'no-cookie' };
  }

  // ② 完整性：缺关键字段 ⇒ 未登录/降级，直接放行
  var chk = checkCookie(cookie);
  if (!chk.ok) {
    log('Cookie 不完整（缺 ' + chk.missing.join(' / ') + '）⇒ 多半是未登录态，跳过');
    return { hit: false, skip: 'incomplete-cookie', missing: chk.missing };
  }

  // ③ 响应体确认登录态：Result=0 且 Data.UserId 存在
  var li = parseLoginInfo(resp && resp.body);
  if (!li.ok) {
    log('响应不是已登录态（' + li.why + '）⇒ 跳过');
    return { hit: false, skip: 'not-login', why: li.why };
  }

  var c = { cookie: cookie, userId: li.userId, guid: li.guid };
  var fp = cookieFp(cookie);
  var why = skipReason(fp);
  if (why) {
    log('跳过（' + why + '）');
    return { hit: true, skipped: true, reason: why };
  }
  // ★★★ 先占位再干活：QX 对同一批并发请求各起一个实例，先 mark 才能让后面的实例看到
  markTry(fp, false);

  log('命中 Cookie（' + cookie.length + ' 字符 / ' + Object.keys(chk.map).length + ' 字段）→ cmfuToken=' +
    mask(chk.map.cmfuToken) + '，UserId=' + li.userId + (li.guid ? '，Guid=' + li.guid : '') +
    '（配置来源：' + (CFG._SRC || '默认') + '）');

  try {
    var r = await syncQD({ cookie: cookie, userId: li.userId });
    markTry(fp, r.ok);
    saveDisplay(c, r.detail, r.ok);
    notify(r.ok ? '✅ ' + r.detail : '❌ ' + r.detail, notifyBody(c, r.ok ? '' : r.detail));
    return { hit: true, result: r };
  } catch (e) {
    markTry(fp, false);
    var msg = e && e.message ? e.message : String(e);
    log('❌ ' + msg);
    saveDisplay(c, '失败：' + msg, false);
    notify('❌ 失败', notifyBody(c, msg));
    return { hit: true, error: msg };
  }
}

function notify(sub, body) {
  if (!CFG.NOTIFY) return;
  if (typeof $notify === 'undefined') return;
  $notify('起点读书', sub, body);
}

/** 通知正文：账号（UserId/Guid）+ cmfuToken 指纹；失败时把原因拼在最后 */
function notifyBody(c, extra) {
  var full = CFG.NOTIFY_FULL;
  var p = [];
  p.push('UserId=' + (c.userId || '?'));
  if (c.guid) p.push('Guid=' + c.guid);
  var ct = cookieValue(c.cookie, 'cmfuToken');
  p.push('cmfuToken=' + (full ? ct : mask(ct)));
  if (extra) p.push(extra);
  return p.join(' · ');
}

// ───────────────────────── 自测（Node）
async function selftest() {
  var pass = 0, total = 0;
  function chk(name, cond) {
    total++;
    if (cond) pass++;
    log((cond ? '✅ ' : '❌ ') + name);
  }

  // 合成 cookie：形状/长度对齐 HAR（值全是假的，不含任何真实凭据）
  var qdhPlain = [];
  for (var i = 0; i < 20; i++) qdhPlain.push('f' + i);
  var QDHeader = Buffer.from(qdhPlain.join('|'), 'utf8').toString('base64');
  var CT = 'T'.repeat(250);
  var CK = 'uuid=11112222.3333; QDH=' + Buffer.from('x'.repeat(60)).toString('base64') +
    '; QDHeader=' + QDHeader + '; _csrfToken=' + 'c'.repeat(40) + '; appId=12; areaId=40; bar=88' +
    '; cmfuToken=' + CT + '; mode=normal; newstatisticUUID=' + 'n'.repeat(21) +
    '; qid=' + 'q'.repeat(36) + '; qidth=' + 'q'.repeat(36) + '; trackId=' + 't'.repeat(35) +
    '; wal=1; ywguid=800000000001; ywkey=' + 'k'.repeat(12);
  var CK2 = CK.replace('cmfuToken=' + CT, 'cmfuToken=' + ('U'.repeat(250)));

  // ① cookie 解析 / 完整性
  var c1 = checkCookie(CK);
  chk('cookie 解析：16 字段全部就位', c1.ok && Object.keys(c1.map).length === 16);
  chk('cookie 解析：字段顺序无关', checkCookie(CK.split('; ').reverse().join('; ')).ok);
  var c2 = checkCookie(CK.replace(/cmfuToken=[^;]*/, 'cmfuToken='));
  chk('缺 cmfuToken ⇒ 判不完整', !c2.ok && c2.missing.join(',') === 'cmfuToken');
  chk('缺 QDHeader ⇒ 判不完整', !checkCookie(CK.replace(/QDHeader=[^;]*/, '')).ok);
  chk('空 cookie ⇒ 判不完整', !checkCookie('').ok);

  // ② getlogininfo 响应判据
  var li1 = parseLoginInfo('{"Data":{"Guid":"800010000001","Time":"1700000000000","UserId":"10000001"},"Message":"","Result":"0"}');
  chk('响应判据：Result="0" + UserId', li1.ok && li1.userId === '10000001' && li1.guid === '800010000001');
  chk('响应判据：数字 0 + 数字 UserId', parseLoginInfo('{"Result":0,"Data":{"UserId":123456}}').ok);
  chk('响应判据：Result 非 0 ⇒ 不认', !parseLoginInfo('{"Result":"-1","Data":{"UserId":"1"}}').ok);
  chk('响应判据：无 UserId ⇒ 不认', !parseLoginInfo('{"Result":"0","Data":{}}').ok);
  chk('响应判据：非 JSON ⇒ 不认', !parseLoginInfo('<html>').ok);

  // ③ buildNextValue
  var b1 = buildNextValue('', CK, '10000001');
  chk('纯串：整串替换', b1.value === CK && b1.mode === 'plain');
  var b2 = buildNextValue(JSON.stringify({ '10000001': 'old' }), CK, '10000001');
  chk('JSON：同 UserId key 更新', b2.mode === 'json:update-uid' && JSON.parse(b2.value)['10000001'] === CK);
  var b3 = buildNextValue(JSON.stringify({ myacc: 'old' }), CK, '10000001');
  chk('JSON：单 key 自定义名也更新', b3.mode === 'json:update-single' && JSON.parse(b3.value).myacc === CK);
  var b4 = buildNextValue(JSON.stringify({ '111': 'a', '222': 'b' }), CK, '10000001');
  var b4o = JSON.parse(b4.value);
  chk('JSON：多账号新增 UserId，保留其它', b4.mode === 'json:add' && b4o['10000001'] === CK && b4o['111'] === 'a' && b4o['222'] === 'b');
  var b5 = buildNextValue(JSON.stringify({ other: 'uuid=x; cmfuToken=' + CT }), CK, '999');
  chk('JSON：按 cmfuToken 匹配更新', b5.mode === 'json:update-token' && JSON.parse(b5.value).other === CK);
  var b6 = buildNextValue('not-json', CK, '10000001');
  chk('非 JSON 值：整串替换', b6.mode === 'plain' && b6.value === CK);

  // ④ patchVar / appendVar / extractVal
  var doc = "#!/bin/sh\nexport QDREADER_COOKIE='old'\nexport OTHER='1'\n";
  var p1 = patchVar(doc, 'QDREADER_COOKIE', CK);
  chk('patchVar 替换 1 行', p1.found === 1 && p1.hits.length === 1 &&
    p1.text.indexOf("export QDREADER_COOKIE='" + CK + "'") >= 0 && p1.text.indexOf("export OTHER='1'") >= 0);
  var p2 = patchVar(p1.text, 'QDREADER_COOKIE', CK);
  chk('patchVar 幂等（同值 hits=0）', p2.found === 1 && p2.hits.length === 0 && p2.text === p1.text);
  var doc2 = "QDREADER_COOKIE='a'\nQDREADER_COOKIE='b'\n";
  var p3 = patchVar(doc2, 'QDREADER_COOKIE', CK);
  chk('patchVar 同名多行全部替换', p3.found === 2 && p3.hits.length === 2);
  var ap = appendVar("#!/bin/sh\nexport OTHER='1'\n", 'QDREADER_COOKIE', CK);
  chk('appendVar 行不存在才追加', ap.hits.length === 1 && ap.hits[0].old === '(不存在)' &&
    ap.text.indexOf("export QDREADER_COOKIE='" + CK + "'\n") >= 0);
  var tricky = "a'b\"c";
  var tline = 'export QDREADER_COOKIE=' + escShell(tricky);
  chk('escShell + extractVal 往返（单引号转义）', extractVal(tline) === tricky);
  var fv = findVarValue(doc2, 'QDREADER_COOKIE');
  chk('findVarValue 取最后一行（shell 生效值）', fv.found === 2 && fv.value === 'b' && fv.lineNo === 2);
  chk('lineDiff 尾换行不算差异', lineDiff('a\nb\n', 'a\nb\nc\n').length === 1 && lineDiff('a\nb\n', 'a\nb\n').length === 0);

  // ⑤ 端到端：mock 青龙（本地 http server，不碰真实面板）
  var e2e = await e2eMock(CK, CT);
  total += e2e.total; pass += e2e.pass;

  log('自测 ' + pass + '/' + total + ' 通过');
  return pass === total;
}

/** 起一个内存里的假青龙，把 syncQD 完整流程跑一遍（写入 / 幂等 / 回读不一致回滚 / MIN_LEN） */
async function e2eMock(CK, CT) {
  var http = require('http');
  var pass = 0, total = 0;
  function chk(name, cond) { total++; if (cond) pass++; log((cond ? '✅ ' : '❌ ') + name); }

  var pad = '';
  for (var i = 0; i < 40; i++) pad += '# filler line ' + i + '\n';
  var baseDoc = '#!/bin/sh\n' + pad + 'export QDREADER_COOKIE=\'{"10000001":"old-cookie"}\'\nexport OTHER=\'1\'\n';
  var state = { file: baseDoc, saves: 0, tamper: null };

  var server = http.createServer(function (req, res) {
    var u = req.url;
    if (u.indexOf('/open/auth/token') === 0) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: { token: 'mock-token' } }));
      return;
    }
    if (u.indexOf('/open/configs/detail') === 0) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 200, data: state.file }));
      return;
    }
    if (u.indexOf('/open/configs/save') === 0) {
      var b = '';
      req.on('data', function (c) { b += c; });
      req.on('end', function () {
        var j = JSON.parse(b);
        state.saves++;
        state.file = j.content;
        if (state.tamper) { state.file = state.tamper(j.content); state.tamper = null; }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ code: 200, message: '保存成功' }));
      });
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(function (r) { server.listen(0, '127.0.0.1', r); });
  var port = server.address().port;

  var oldHost = CFG.QL_HOST, oldId = CFG.QL_CLIENT_ID, oldSec = CFG.QL_CLIENT_SECRET;
  CFG.QL_HOST = 'http://127.0.0.1:' + port;
  CFG.QL_CLIENT_ID = 'mock-id';
  CFG.QL_CLIENT_SECRET = 'mock';

  try {
    // 1) 第一次：JSON 同 key 更新，写入 1 行
    var r1 = await syncQD({ cookie: CK, userId: '10000001' });
    var expectVal = JSON.stringify({ '10000001': CK });
    chk('e2e 写入成功（json:update-uid）', r1.ok && r1.changed && r1.detail === '已写入 1 行' && r1.mode === 'json:update-uid');
    chk('e2e 文件内容正确且其它行未动',
      state.file.indexOf("export QDREADER_COOKIE='" + expectVal + "'") >= 0 && state.file.indexOf("export OTHER='1'") >= 0);
    var saveAfter1 = state.saves;

    // 2) 第二次同值：幂等无变化，不再 save
    var r2 = await syncQD({ cookie: CK, userId: '10000001' });
    chk('e2e 同值幂等（无变化、不写盘）', r2.ok && !r2.changed && r2.detail === '无变化' && state.saves === saveAfter1);

    // 3) 回读不一致 ⇒ 自动回滚到原文
    var beforeTamper = state.file;
    state.tamper = function () { return 'CORRUPTED BY MOCK'; };
    var r3 = await syncQD({ cookie: CK.replace('cmfuToken=' + CT, 'cmfuToken=' + 'U'.repeat(250)), userId: '10000001' });
    chk('e2e 回读不一致 ⇒ 回滚成功', r3.ok === false && r3.rolledBack === true && r3.detail === '已回滚' && state.file === beforeTamper);

    // 4) MIN_LEN 保护
    state.file = 'tiny';
    var threw = '';
    try { await syncQD({ cookie: CK, userId: '10000001' }); } catch (e) { threw = e.message; }
    chk('e2e 原文过短 ⇒ 中止不写', threw.indexOf('原文仅') >= 0 && state.file === 'tiny');
  } finally {
    CFG.QL_HOST = oldHost; CFG.QL_CLIENT_ID = oldId; CFG.QL_CLIENT_SECRET = oldSec;
    await new Promise(function (r) { server.close(r); });
  }
  return { pass: pass, total: total };
}

// ───────────────────────── 入口
(function main() {
  var argv = isNode() && typeof process !== 'undefined' ? process.argv : [];
  if (isNode() && argv.indexOf('--selftest') >= 0) {
    selftest().then(function (ok) { process.exit(ok ? 0 : 1); });
    return;
  }
  // QX：script-response-body 被触发时 $response 一定存在（$request 同上下文也可读）
  if (typeof $response !== 'undefined' && $response) {
    var req = (typeof $request !== 'undefined') ? $request : null;
    loadCfg();
    onResponse(req, $response).then(function () {
      $done({});                                  // 原响应原样放行
    }).catch(function (e) {
      // ★ 绝不能静默吞异常：否则「什么都没打」会被误判成「脚本没触发」
      log('❌ 脚本异常：' + (e && e.message ? e.message : String(e)));
      $done({});
    });
    return;
  }
  // Node 直接跑：等价于一次「从 env 取 cookie 同步」（QDREADER_COOKIE + QD_USERID）
  if (isNode() && require.main === module) {
    loadCfg();
    CFG.COOKIE = process.env.QDREADER_COOKIE || CFG.COOKIE || '';
    if (argv.indexOf('--dry-run') >= 0) CFG.DRY_RUN = true;
    syncQD({ cookie: CFG.COOKIE, userId: process.env.QD_USERID || '' }).then(function (r) {
      log('结果：' + r.detail);
      process.exit(r.ok ? 0 : 1);
    }).catch(function (e) {
      log('❌ ' + (e && e.message ? e.message : e));
      process.exit(1);
    });
  }
})();

if (isNode()) {
  module.exports = {
    parseCookie: parseCookie,
    checkCookie: checkCookie,
    cookieValue: cookieValue,
    parseLoginInfo: parseLoginInfo,
    buildNextValue: buildNextValue,
    patchVar: patchVar,
    appendVar: appendVar,
    lineDiff: lineDiff,
    extractVal: extractVal,
    findVarValue: findVarValue,
    syncQD: syncQD,
    onResponse: onResponse,
    CFG: CFG,
    selftest: selftest
  };
}
