'use strict';

/* ============================================================
 * JavDB 站源模块 v2.0.9 —— 网页版 Cookie 取流（复活 1.0.x 路径）
 * 有碼排行榜(日/週/月) · 分類瀏覽 · 詳情 · 演員作品 · 刷劇流 · 預告片
 *
 * 预告片取流走网页 /v/<id>/preview_url + 登录 Cookie，返回 m3u8 直链；
 * 不依赖官方 App API、不需要 JWT、不需要 jdsignature，规避 1.9.44 签名轮换。
 * 凭据（Cookie）不写死在包里，由用户在登录框粘贴，仅存本机 state。
 * ============================================================ */

var SITE = 'javdb';
var BASE = 'https://javdb.com';
var UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
/* detail 里标记预告片分集的 scheme，resolveMedia 从 chapter.videoUrl 解出 sid */
var JAVDB_PLAY_SCHEME = 'javdb-preview://';

/* 内置登录 Cookie：故意留空——凭据不写死进包，由用户在登录框粘贴，仅存本机 state。
 * 兼容旧版：若用户此前把 Cookie 存进了 host 全局配置/存储，仍会作为兜底读取。 */
var COOKIE = '';
/* 显式登出标记：存进 state 后压制内置 Cookie，避免登出又回退到内置值 */
var CLEARED = '__JAVDB_LOGOUT__';

/* 登录态持久化键：模块内粘贴的 Cookie 存这里（host.saveState 自动按模块 id 隔离） */
var AUTH_STATE = 'auth_cookie';

/* ============================================================
 * 基础工具
 * ============================================================ */

function savedCookie() {
  try {
    if (host && typeof host.loadState === 'function') {
      var raw = host.loadState(AUTH_STATE);
      if (raw && String(raw).trim()) return String(raw).trim();
    }
  } catch (e) {}
  return '';
}

/* 剔除 Cloudflare 人机验证凭证 cf_clearance。
 * 它绑定抓取时的浏览器 UA + IP；用户在 Alook(iOS) 抓取，模块/播放器用 Mac Chrome UA，
 * 两者不匹配时 Cloudflare 判定凭证盗用 → 返回验证页 → 列表空、预告片取不到（1.0.2 旧病）。
 * 登录态 _jdb_session / remember_me_token 不绑 UA，保留即可。
 * 顺带把换行/多余空格规范化成 "k=v; k=v"。 */
function sanitizeCookie(c) {
  if (!c) return '';
  var parts = String(c).split(';');
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    if (!p) continue;
    if (/^cf_clearance\s*=/i.test(p)) continue;
    out.push(p);
  }
  return out.join('; ');
}

function cookieValue() {
  var saved = savedCookie();
  if (saved === CLEARED) return '';
  if (saved) return sanitizeCookie(saved);
  if (COOKIE) return sanitizeCookie(COOKIE);
  try {
    if (host && typeof host.getConfig === 'function') {
      var v = host.getConfig('javdb_cookie');
      if (v) return sanitizeCookie(String(v));
    }
  } catch (e) {}
  try {
    if (host && host.storage && typeof host.storage.get === 'function') {
      var v2 = host.storage.get('javdb_cookie');
      if (v2) return sanitizeCookie(String(v2));
    }
  } catch (e2) {}
  return '';
}

function loggedIn() {
  return !!cookieValue();
}

function bodyOf(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.body === 'string') return res.body;
  if (typeof res.text === 'function') {
    try { return String(res.text()); } catch (e) {}
  }
  if (typeof res.data === 'string') return res.data;
  if (res.data) {
    try { return JSON.stringify(res.data); } catch (e2) {}
  }
  return '';
}

/* iOS Safari UA：用户在 Alook(iOS) 抓的 cf_clearance 绑定该 UA + IP。
 * 主页面（详情/榜单/分区/演员）若被 over18 / Cloudflare 挡回验证页，
 * 用 iOS UA + 用户粘贴的完整 Cookie（含 cf_clearance）重试——这正是用户
 * 在 Alook 里能正常浏览的环境。搜索/预告片带 X-Requested-With 本就不被挡，
 * 不受影响。 */
var IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

/* 取原始 Cookie（含 cf_clearance），仅用于 iOS UA 重试 */
function rawCookie() {
  try {
    if (host && typeof host.loadState === 'function') {
      var raw = host.loadState(AUTH_STATE);
      if (raw && String(raw).trim() && raw !== CLEARED) return String(raw).trim();
    }
  } catch (e) {}
  return '';
}

/* 是否为 over18 / Cloudflare 验证页（这些不是真正的影片数据） */
function isChallengeHtml(h) {
  if (!h) return true;
  return /modal\s+is-active\s+over18-modal|over18\?respond=1|cf-challenge|cf-browser-verification|Just a moment|Checking your browser|Attention Required/i.test(String(h).slice(0, 6000));
}

function fetchOnce(url, ua, cookie, extra) {
  var h = {
    'User-Agent': ua,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7'
  };
  if (cookie) h['Cookie'] = cookie;
  if (extra) {
    for (var k in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, k)) h[k] = extra[k];
    }
  }
  // App 的 host.fetch 只接受单个请求对象（method/url/headers/...），不是浏览器式 fetch。
  var req = {
    method: 'GET', url: url, headers: h,
    timeoutMs: 15000, limit: 4 << 20, followRedirects: true
  };
  try { return bodyOf(host.fetch(req)); } catch (e) { return ''; }
}

function httpGet(url, extra) {
  var ck = cookieValue();
  var r1 = fetchOnce(url, UA, ck, extra);
  if (!isChallengeHtml(r1)) return r1;
  // 主页面被拦：用 iOS UA + 完整 Cookie（含 cf_clearance）重试，还原用户在 Alook 的环境。
  var full = rawCookie();
  if (full && full !== ck) {
    var r2 = fetchOnce(url, IOS_UA, full, extra);
    if (!isChallengeHtml(r2)) return r2;
    var r3 = fetchOnce(url, IOS_UA, ck, extra);
    if (!isChallengeHtml(r3)) return r3;
  }
  return r1;
}

function relativeGet(path, extra) {
  if (path.indexOf('http') === 0) return httpGet(path, extra);
  return httpGet(BASE + path, extra);
}

function ent(s) {
  if (!s) return '';
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, function (m, d) {
      try { return String.fromCharCode(parseInt(d, 10)); } catch (e) { return m; }
    });
}

function strip(s) {
  if (!s) return '';
  return ent(String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function one(re, s, g) {
  if (!s) return '';
  var m = re.exec(s);
  if (!m) return '';
  return strip(m[g || 1]);
}

function dId(sid) {
  try {
    if (host && typeof host.dramaId === 'function') return host.dramaId(sid);
  } catch (e) {}
  return SITE + ':' + sid;
}

function absUrl(u) {
  if (!u) return '';
  if (u.indexOf('//') === 0) return 'https:' + u;
  if (u.indexOf('http') === 0) return u;
  if (u.indexOf('/') === 0) return BASE + u;
  return BASE + '/' + u;
}

/* 日志用的安全序列化：失败时降级为 String */
function safeJson(v) {
  try { return JSON.stringify(v).slice(0, 600); } catch (e) { return String(v).slice(0, 600); }
}

/* 从 preview_url 上游返回中鲁棒提取预告片直链（覆盖 JSON / HTML / 裸链接）。
 *
 * 关键修复(v2.0.9)：真机返回形如
 *   {"url":"/movies/ttm3u8/preview/KnVVP/0/720p.m3u8?sign=xxx\u0026t=1797314491"}
 * 其中 & 被序列化成 \u0026。若直接正则提取，地址里会残留 "\u0026"，
 * 播放器拿到的签名参数就错了（sign/t 校验失败）→ 表现为"无可用播放线路"。
 * 所以第一步必须 JSON.parse 让引擎正确解码转义，再取字段。 */
function extractPreviewUrl(raw) {
  if (!raw) return '';
  var s = String(raw).trim();

  // 1) 优先整段 JSON 解析：自动把 \u0026 → &、\/ → /，最可靠
  try {
    var j = JSON.parse(s);
    if (j && typeof j === 'object') {
      var keys = ['url','preview_url','video_url','play_url','videoUrl','previewUrl','m3u8','mp4','src','link'];
      for (var i = 0; i < keys.length; i++) {
        var v = j[keys[i]];
        if (v && typeof v === 'string' && /\.(m3u8|mp4)|preview/i.test(v)) {
          return v.replace(/\\\//g, '/');
        }
      }
      // 嵌套一层 data
      if (j.data && typeof j.data === 'object') {
        for (var k2 = 0; k2 < keys.length; k2++) {
          var v2 = j.data[keys[k2]];
          if (v2 && typeof v2 === 'string' && /\.(m3u8|mp4)|preview/i.test(v2)) {
            return v2.replace(/\\\//g, '/');
          }
        }
      }
    }
  } catch (e) {}

  // 2) 兜底：HTML/裸链接场景，先把已知 JSON 转义还原再匹配
  var decoded = s.replace(/\\u0026/ig, '&').replace(/\\\//g, '/').replace(/\\u002F/ig, '/');
  var keyRe = /(?:^|["'\s])(?:url|preview_url|video_url|play_url|videoUrl|previewUrl|m3u8|mp4|src|link)["'\s]*[:=]\s*["']([^"']+)["']/i;
  var m = keyRe.exec(decoded);
  if (m && m[1]) return m[1].replace(/\\\//g, '/');
  var directRe = /(https?:\\?\/\\?\/[^\s"'<>]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>]*)?)/i;
  var d = directRe.exec(decoded);
  if (d && d[1]) return d[1].replace(/\\\//g, '/');
  return '';
}

/* ============================================================
 * 列表卡片解析
 * ============================================================ */

/* 严格番号校验：只接受形如 ABP-123 / MDSR-892 / 259LUXU-123 / ABC123 的编号。
 * 带中文、纯中文、普通单词一律否决——避免把中文标题或common词当番号（换源优化依赖准确番号）。
 * 覆盖扩展番号：FC2-PPV-1234567 / 10MUSUME-123 / 259LUXU-123 / MDSR-892A 等。
 * 也覆盖纯数字番号：一本道 032715_003 / Caribbean 032715-003 / HEYZO 1234 等——
 * 这些是合法番号，不能因为没有字母就被否决（否则标题退化成 sid，如 V4ODK）。 */
function validNumber(s) {
  if (!s) return '';
  var v = String(s).trim().toUpperCase();
  if (/[\u4E00-\u9FFF]/.test(v)) return '';
  // 字母型番号
  if (/[A-Z]/.test(v)) {
    if (/^[A-Z]{1,12}-\d{2,6}([A-Z]{1,3})?$/.test(v)) return v;      // ABP-123 / MDSR-892A
    if (/^\d{2,6}[A-Z]{1,4}-?\d{2,6}$/.test(v)) return v;            // 259LUXU-123
    if (/^[A-Z]{2,8}\d{2,6}$/.test(v)) return v;                      // ABC123
    if (/^\d{1,4}[A-Z]{1,12}-\d{2,8}$/.test(v)) return v;            // 10MUSUME-123
    if (/^[A-Z0-9]{1,12}(?:-[A-Z0-9]{1,12}){1,3}$/.test(v) && /\d/.test(v)) return v; // FC2-PPV-1234567 / 多段番号
    return '';
  }
  // 纯数字番号：必须带结构（分隔符或固定长度），避免把评分/标签数字当番号。
  if (/^\d{6,8}[_-]\d{2,4}$/.test(v)) return v;                      // 032715_003 / 032715-003（一本道/Caribbean）
  if (/^\d{3,5}[_-]\d{2,4}$/.test(v)) return v;                      // 1234_001 短日期型
  if (/^\d{4,6}$/.test(v)) return v;                                 // HEYZO 1234 / 纯数字番号
  return '';
}

/* 番号本体：只保留字母、数字、连字符与下划线，去掉站点附加的中文/空白/括号等文字。 */
function plainCode(s) {
  var v = String(s || '').trim().toUpperCase();
  v = v.replace(/[^A-Z0-9_-]/g, '');
  v = v.replace(/^[-_]+|[-_]+$/g, '');
  if (!/\d/.test(v) || !/^[A-Z0-9_-]+$/.test(v)) return '';
  // 至少要有字母，或纯数字番号结构，避免把孤立的数字标签当番号
  if (!/[A-Z]/.test(v) && !/^\d{3,8}[_-]\d{2,4}$/.test(v) && !/^\d{4,6}$/.test(v)) return '';
  return v;
}

/* 统一的标题三件套契约（与 MissAV / XP天堂 等模块保持一致）：
 *   title  = 纯番号（字母+数字），绝不带「无码/中文字幕」等任何文字；
 *   name   = 原始片名（详情/展示用）；
 *   number = 番号（跨源互通精确匹配）。
 * 番号一律从字段里严格提取；提取不到时 title 用规整后的 sid（JavDB 短 ID，本身是
 * 字母数字，绝不含中文），不再回退到中文片名——从源头杜绝标题里出现「无码」等文字。 */
function codeTitleOf(rawTitle) {
  var t = String(rawTitle || '').trim();
  var head = /^([A-Za-z0-9][\w.\-]{1,40})\s+/.exec(t);
  if (head) {
    var n = validNumber(head[1]) || plainCode(head[1]);
    if (n) return n;
  }
  var any = /(?:^|[\s>\-_])([A-Z]{1,12}-\d{2,8}[A-Z]{0,3}|[A-Z]{2,8}\d{2,6}|\d{3,8}[_-]\d{2,4})(?=$|[\s<\-_])/i.exec(t);
  return any ? (validNumber(any[1]) || plainCode(any[1])) : '';
}

function applyNumberContract(drama, number, sid, rawTitle) {
  var original = String(rawTitle || '') !== '' ? String(rawTitle) : String(number || '').toUpperCase();
  var num = validNumber(number) || codeTitleOf(rawTitle) || validNumber(original) || plainCode(number);
  if (!num) num = codeTitleOf(original) || plainCode(original);
  var code = num || plainCode(sid) || String(sid || '').toUpperCase();
  drama.title = code;
  drama.name = original;
  drama.number = num;
  return num;
}

function parseCards(html) {
  var out = [];
  if (!html) return out;

  // 放宽 ID 字符集/长度：JavDB 短 ID 含数字/大小写，允许下划线，4-24 位
  var re = /<a[^>]+href="\/v\/([A-Za-z0-9_]{4,24})"[^>]*>/g;
  var seen = {};
  var m;
  var cardSample = '';

  while ((m = re.exec(html)) !== null) {
    var sid = m[1];
    if (seen[sid]) continue;

    if (!cardSample) cardSample = html.slice(m.index, m.index + 700).replace(/\s+/g, ' ');

    var start = m.index;
    var end = html.indexOf('class="item"', start + m[0].length);
    var chunk;
    if (end > 0 && end - start < 2000) {
      chunk = html.slice(start, end);
    } else {
      chunk = html.slice(start, start + 1200);
    }

    var titleAttr = one(/title="([^"]*)"/i, m[0]);
    var titleNode = one(/<div class="video-title">([\s\S]*?)<\/div>/i, chunk);
    if (!titleNode) {
      titleNode = one(/<div class="video-title[^"]*">([\s\S]*?)<\/div>/i, chunk, 1);
    }

    var num = '';
    var titleText = '';

    // 1) 优先从专门的元素/属性取番号（最可靠）
    //    JavDB 卡片常见：<div class="uid">ABP-123</div> / <span class="code"> / title 属性开头
    num = validNumber(one(/<div class="(?:uid|code|number|video-id)">([\s\S]*?)<\/div>/i, chunk));
    if (!num) num = validNumber(one(/<span class="(?:uid|code|number)">([\s\S]*?)<\/span>/i, chunk));
    if (!num) num = validNumber(titleAttr);
    if (!num) {
      var anyCode = /(?:^|[\s>])([A-Z]{1,12}-\d{2,6}[A-Z]{0,3})(?=$|[\s<])/i.exec(chunk);
      if (anyCode) num = validNumber(anyCode[1]);
    }

    // 2) 标题文本：拆出番号 + 中文名；番号必须严格合法，否则整段当中文名
    if (titleNode) {
      var nm = /^([A-Za-z0-9][\w.\-]{1,40})\s+([\s\S]+)$/.exec(titleNode);
      var headNum = nm ? validNumber(nm[1]) : '';
      if (headNum) {
        if (!num) num = headNum;
        titleText = nm[2].trim();
      } else {
        titleText = titleNode;
      }
    }
    if (!titleText) {
      titleText = titleAttr.replace(/^\s*[A-Za-z0-9]+-\d+[A-Z]{0,3}\s*/i, '').trim();
    }
    // 番号再兜底：从中文片名里严格抠出番号本体（如「无码 SSIS-959 …」只取 SSIS-959）。
    if (!num) num = codeTitleOf(titleText) || codeTitleOf(titleAttr) || plainCode(titleAttr) || plainCode(titleText);

    var cover = one(/<img[^>]+src="([^"]+)"/i, chunk);
    if (!cover) cover = one(/<img[^>]+data-src="([^"]+)"/i, chunk);

    var scoreTxt = one(/<div class="score">([\s\S]*?)<\/div>/i, chunk);
    var scoreNum = '';
    var sm = /([\d.]+)\s*分/.exec(scoreTxt);
    if (sm) scoreNum = sm[1];

    // 日期：只接受标准日期，避免把 meta 里的「热门/次數」当日期显示成「热门 上线」。
    var dateTxt = '';
    var dm = /(20\d{2}-\d{1,2}-\d{1,2})/.exec(chunk);
    if (dm) dateTxt = dm[1];

    var tags = [];
    var tre = /<span class="tag[^"]*">([^<]+)<\/span>/g, tm;
    while ((tm = tre.exec(chunk)) !== null) {
      var tv = strip(tm[1]);
      if (tv && tags.indexOf(tv) < 0) tags.push(tv);
    }

    seen[sid] = 1;
    var card = {
      id: dId(sid),
      sourceId: sid,
      title: sid,
      name: titleText || num || sid,
      number: num,
      cover: absUrl(cover),
      coverUrl: absUrl(cover),
      thumb: absUrl(cover),
      desc: '',
      category: tags.length ? tags[0] : '',
      tags: tags,
      score: scoreNum,
      releaseDate: dateTxt,
      // App 详情页读 onlineDate 显示「日期 上线」。
      onlineDate: dateTxt,
      year: dateTxt ? dateTxt.slice(0, 4) : '',
      totalEpisode: 1,
      episodeCount: 1,
      source: SITE,
      detailUrl: BASE + '/v/' + sid
    };
    // 标题契约：title 必须是纯番号（字母+数字），没有文字；name 保留中文片名。
    applyNumberContract(card, num, sid, titleText);
    out.push(card);
  }

  // 卡片结构诊断：存第一个卡片的 HTML 样本，便于定位「抓到了但解析不到」
  if (cardSample) {
    try {
      if (typeof host.saveState === 'function') host.saveState('javdb_card_sample', cardSample);
    } catch (e) {}
  }

  return out;
}

/* ============================================================
 * 分页结果
 * ============================================================ */

function listResult(html, page) {
  var items = parseCards(html);
  var hasMore = false;
  if (items.length) {
    if (/rel="next"/i.test(html)) hasMore = true;
    else if (new RegExp('page=' + (page + 1) + '(?!\\d)').test(html)) hasMore = true;
    else if (/[?&]page=\d+/.test(html) && items.length >= 30) hasMore = true;
  }
  return {
    items: items,
    dramas: items,
    list: items,
    page: page,
    hasMore: hasMore,
    nextPage: hasMore ? page + 1 : null,
    degraded: false,
    warning: ''
  };
}

function needLoginResult(msg) {
  return {
    items: [],
    dramas: [],
    list: [],
    page: 1,
    hasMore: false,
    needLogin: true,
    degraded: true,
    message: msg || '此功能需要登入 JavDB',
    warning: msg || '此功能需要登入 JavDB'
  };
}

/* ============================================================
 * 分类
 * ============================================================ */

var CATS = [
  // TOP250 有碼總榜：置于最前，找剧页 tab 顺序为 推薦/全部/TOP250/有碼/歐美/無碼。
  // 榜单页 /rankings/top 与列表页同结构（/v/ID 卡片），走同一 catalogPage/listResult，
  // 分页用 ?page=，免登录。
  { id: 'top250', name: 'TOP250', path: '/rankings/top', needLogin: false },
  { id: 'censored', name: '有碼', path: '/censored', needLogin: false },
  { id: 'western', name: '歐美', path: '/western', needLogin: false },
  { id: 'uncensored', name: '無碼', path: '/uncensored', needLogin: true }
];

function validCategory(id) {
  if (!id) return false;
  for (var i = 0; i < CATS.length; i++) {
    if (CATS[i].id === id) return true;
  }
  return false;
}

function categories() {
  var out = [];
  for (var i = 0; i < CATS.length; i++) {
    out.push({ id: CATS[i].id, name: CATS[i].name, title: CATS[i].name });
  }
  return out;
}

function catalogPage(page, cat, filter) {
  // 参数顺序必须与 core 调用约定一致：core 传 (page, category)。
  // 旧版误写成 (cat, page)，导致分类被当成页码、页码被当成分类，
  // 表现为分类永远停在有码第一页、翻页/切换失效。
  var id = cat && cat.id ? cat.id : (cat || 'censored');
  if (!validCategory(id)) id = 'censored';
  var p = parseInt(page, 10) || 1;
  if (p < 1) p = 1;

  var conf = null;
  for (var i = 0; i < CATS.length; i++) {
    if (CATS[i].id === id) conf = CATS[i];
  }
  if (!conf) conf = CATS[0];

  var url = BASE + conf.path + '?page=' + p;
  var html = httpGet(url);

  if (!html || /openAuthModal\('signin'\)/.test(html.slice(0, 300))) {
    if (conf.needLogin) return needLoginResult('無碼區需要登入 JavDB 後才能瀏覽');
  }

  var result = listResult(html, p);
  // 首卡诊断(v2.0.10)：记录每个分类抓到的第一张卡片真实解析结果，
  // 定位「每个分类第一个都是 javdb 空壳」——看首卡 id/title 是否是 sid/番号，
  // 以及抓到的 HTML 是否被 challenge/over18 拦截。
  try {
    if (typeof host.saveState === 'function') {
      var first = (result.items && result.items[0]) || null;
      var diag = 'cat=' + id + ' len=' + (html ? html.length : 0) +
        ' cards=' + (result.items ? result.items.length : 0) +
        ' over18=' + (/over18-modal|已滿18歲|respond=1/i.test(html || '') ? 'Y' : 'N') +
        ' challenge=' + (isChallengeHtml(html) ? 'Y' : 'N') +
        (first ? (' | first id=' + first.id + ' srcId=' + first.sourceId + ' title=' + first.title + ' num=' + (first.number || '')) : ' | first=NONE');
      host.saveState('javdb_catalog_diag', diag);
    }
  } catch (e) {}

  return result;
}

/* ============================================================
 * 榜单
 * ============================================================ */

var RANKS = [
  { id: 'daily', name: '日榜' },
  { id: 'weekly', name: '週榜' },
  { id: 'monthly', name: '月榜' }
];

var RANK_TYPES = [
  { id: 'censored', name: '有碼', needLogin: false },
  { id: 'uncensored', name: '無碼', needLogin: true },
  { id: 'western', name: '歐美', needLogin: false }
];

function parseRankKind(kind) {
  var k = String(kind || 'censored_daily');
  var t = 'censored';
  var p = 'daily';
  var parts = k.split('_');
  for (var i = 0; i < RANK_TYPES.length; i++) {
    if (parts[0] === RANK_TYPES[i].id) t = parts[0];
  }
  for (var j = 0; j < RANKS.length; j++) {
    if (parts[1] === RANKS[j].id) p = parts[1];
  }
  return { type: t, period: p };
}

function rankingPage(kind, page) {
  var k = parseRankKind(kind);
  var p = parseInt(page, 10) || 1;
  if (p < 1) p = 1;

  var url = BASE + '/rankings/movies?p=' + k.period + '&t=' + k.type;
  if (p > 1) url += '&page=' + p;

  var html = httpGet(url);
  if (!html || /openAuthModal\('signin'\)/.test(html.slice(0, 300))) {
    var need = (k.type === 'uncensored');
    if (need) return needLoginResult('無碼榜需要登入 JavDB');
  }

  var r = listResult(html, p);
  r.kind = k.type + '_' + k.period;
  return r;
}

function rankingKinds() {
  var out = [];
  for (var i = 0; i < RANK_TYPES.length; i++) {
    for (var j = 0; j < RANKS.length; j++) {
      out.push({
        id: RANK_TYPES[i].id + '_' + RANKS[j].id,
        name: RANK_TYPES[i].name + RANKS[j].name
      });
    }
  }
  return out;
}

/* ============================================================
 * 详情页
 * ============================================================ */

function panelFields(html) {
  var out = {};
  // 兼容 class 带修饰（panel-block is-* / 单引号），标签可能是 <strong> / <b> / <span>
  var re = /<div\s+class=["'][^"']*panel-block[^"']*["']\s*>\s*<(?:strong|b|span)[^>]*>\s*([^<:：]{1,20})[:：]\s*<\/(?:strong|b|span)>([\s\S]*?)<\/div>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    var key = strip(m[1]);
    if (!key) continue;
    out[key] = m[2];
  }
  return out;
}

function parseActors(block) {
  var out = [];
  if (!block) return out;
  // 匹配整个 <a href="/actors/xxx"...>...</a>（内部可能含 <img>/<span>），
  // 再从 innerHTML 里分别取名字与头像。旧正则只取 ([^<]*) 遇到嵌套就取空，
  // 导致演员丢失/头像全空。
  var re = /<a\b[^>]*href="\/actors\/([A-Za-z0-9_-]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  var m;
  var seen = {};
  while ((m = re.exec(block)) !== null) {
    var slug = m[1];
    var inner = m[2] || '';
    var tag = m[0] || '';
    var name = strip(inner);
    // title 属性兜底（很多卡片把名字放 title 上）
    if (!name) name = one(/title="([^"]+)"/i, tag);
    if (!slug || !name || seen[slug]) continue;
    seen[slug] = 1;
    var female = /female/i.test(tag);
    var male = /male/i.test(tag) && !female;
    var gender = female ? 'female' : (male ? 'male' : 'female');
    // 头像：优先 <img src/data-src>，再试 style background-image
    var avatar = one(/<img[^>]+(?:data-src|src)="([^"]+)"/i, inner);
    if (!avatar) {
      var bm = /url\(['"]?([^'")]+)['"]?\)/i.exec(inner);
      if (bm) avatar = bm[1];
    }
    out.push({
      id: (gender === 'female' ? 'actress:' : 'actor:') + slug,
      sourceId: slug,
      name: name,
      title: name,
      aliases: [],
      role: gender === 'female' ? 'actress' : 'actor',
      gender: gender,
      avatarUrl: avatar ? absUrl(avatar) : '',
      url: BASE + '/actors/' + slug,
      source: SITE
    });
  }
  return out;
}

function parseDetail(html, sid) {
  if (!html) return {};
  // 验证页/拦截页通常很短（几百字节）；正常详情页远大于此。门槛放宽避免误杀精简版页面。
  if (html.length < 400) return {};
  if (/頁面未找到|Page Not Found/.test(html.slice(0, 3000))) return {};

  var title = one(/<strong class="current-title">([\s\S]*?)<\/strong>/i, html);
  var num = one(/<h2 class="title is-4">\s*<strong>([\s\S]*?)<\/strong>/i, html);
  // 番号严格化：<h2> 里可能是中文片名而非番号，先按番号契约提纯；
  // 取不到再退回 current-title / sid，绝不让中文片名直接当 title。
  num = validNumber(num) || codeTitleOf(num) || validNumber(title) || codeTitleOf(title) || plainCode(num) || '';

  var cover = one(/<img[^>]*class="video-cover"[^>]*src="([^"]+)"/i, html);
  if (!cover) cover = one(/<img[^>]*src="([^"]+)"[^>]*class="video-cover"/i, html);

  var f = panelFields(html);

  function val(key) {
    var raw = f[key];
    if (raw === undefined) raw = f[key.replace(/[:：]+$/, '')];
    if (!raw) return '';
    var span = /<span class="value">([\s\S]*?)<\/span>/i.exec(raw);
    return strip(span ? span[1] : raw);
  }

  var releaseRaw = val('日期') || val('發行日期') || val('发行日期') || val('上映日期');
  var releaseDate = '';
  var rd = /(20\d{2}[-\/]\d{1,2}[-\/]\d{1,2})/.exec(releaseRaw);
  if (rd) releaseDate = rd[1].replace(/\//g, '-');
  // 兜底：panel 标签结构变化导致 val() 抓不到时，从全文找第一个 YYYY-MM-DD。
  if (!releaseDate) {
    var dm = /(20\d{2}[-\/]\d{1,2}[-\/]\d{1,2})/.exec(html);
    if (dm) releaseDate = dm[1].replace(/\//g, '-');
  }
  var durationTxt = val('時長') || val('时长');
  var director = val('導演') || val('导演');
  var maker = val('片商');
  var series = val('系列');
  var score = val('評分') || val('评分');
  if (!score) {
    var sc = /<span class="score[^"]*">([\s\S]*?)<\/span>/i.exec(html);
    if (sc) {
      var sn = /([\d.]+)/.exec(strip(sc[1]));
      if (sn) score = sn[1];
    }
  }

  var cats = [];
  var catsRaw = f['類別'] || f['类别'] || '';
  if (catsRaw) {
    var cre = /<a[^>]*>([^<]*)<\/a>/g, cm;
    while ((cm = cre.exec(catsRaw)) !== null) {
      var cv = strip(cm[1]);
      if (cv && cats.indexOf(cv) < 0) cats.push(cv);
    }
  }

  var actorBlock = f['演員'] || f['演员'] || f['出演'] || f['演員表'] || f['演员表'] || '';
  // 若 panelFields 没抓到演员块（结构差异），退而用全文匹配 /actors/ 链接兜底
  if (!actorBlock || !/href="\/actors\//.test(actorBlock)) {
    actorBlock = html;
  }
  var castList = parseActors(actorBlock);
  var actresses = [];
  var actorNames = [];
  for (var i = 0; i < castList.length; i++) {
    if (castList[i].gender === 'female') actresses.push(castList[i]);
    actorNames.push(castList[i].name);
  }

  var desc = [];
  if (series) desc.push('系列: ' + series);
  if (maker) desc.push('片商: ' + maker);
  if (director) desc.push('導演: ' + director);
  if (cats.length) desc.push('類別: ' + cats.join(' / '));

  var detailDrama = {
    id: dId(sid),
    sourceId: sid,
    title: sid,
    name: title || num || sid,
    number: num,
    cover: absUrl(cover),
    coverUrl: absUrl(cover),
    thumb: absUrl(cover),
    desc: desc.join('\n'),

    category: cats.length ? cats[0] : '',
    tags: cats,
    actors: actorNames,
    actresses: actresses,
    cast: castList,
    director: director,
    studio: maker,
    series: series,
    score: score,
    releaseDate: releaseDate,
    // App 详情页读 onlineDate 显示「YYYY-MM-DD 上线」，releaseDate/year 只是兼容保留。
    onlineDate: releaseDate,
    year: releaseDate ? releaseDate.slice(0, 4) : '',
    duration: durationTxt,
    totalEpisode: 1,
    episodeCount: 1,
    source: SITE,
    detailUrl: BASE + '/v/' + sid,
    canPlay: loggedIn()
  };
  // 番号兜底：panel 的「識別碼/识别码/番号」是网页端最权威的番号来源。
  // <h2 class="title is-4"> 在很多片子（尤其纯数字番号如 032715_003）里其实是中文片名，
  // 之前只认 h2 导致这类番号取不到、标题退化成 sid（如 V4ODK）。这里从 panel 再抠一次。
  if (!num) {
    for (var fk in f) {
      if (!/識別碼|识别码|番号|编号|ID/i.test(fk)) continue;
      var fv = val(fk);
      var pn = validNumber(fv) || codeTitleOf(fv);
      if (pn) { num = pn; break; }
    }
  }
  // 标题契约：title 纯番号无文字；name 保留中文片名；number 供换源精确匹配。
  applyNumberContract(detailDrama, num, sid, title);
  return detailDrama;
}

function detail(sid) {
  var id = String(sid || '').trim();
  if (!id) return {};
  if (id.indexOf(':') > 0) id = id.split(':').pop();

  // 坏剧守卫：历史/缓存里可能残留 io 兜底造出的空壳剧，其 id 就是站源名（javdb:javdb）。
  // 这类 ID 不是真实影片 ID，抓 /v/javdb 必然失败；若继续走兜底会再造空壳剧、反复污染历史
  // 并霸占各分类的继续观看横幅。这里直接返回空 chapters，让 core 判定为无分集，从源头止血。
  if (id === SITE) {
    return { drama: {}, chapters: [] };
  }

  var html = httpGet(BASE + '/v/' + id);
  // 详情抓取诊断：记录 App 真实环境（UA/Cookie）抓到的页面情况，便于区分「被拦截」与「解析失败」
  try {
    if (typeof host.saveState === 'function') {
      host.saveState('javdb_detail_diag',
        'id=' + id +
        ' len=' + (html ? html.length : 0) +
        ' panel=' + ((html.match(/panel-block/g) || []).length) +
        ' actor=' + ((html.match(/href="\/actors\//g) || []).length) +
        ' over18=' + (/over18-modal|已滿18歲|已满18岁|respond=1/.test(html || '') ? 'YES' : 'no') +
        ' head=' + String(html || '').replace(/\s+/g, ' ').slice(0, 120));
    }
  } catch (e) {}
  var d = parseDetail(html, id);
  // 详情页解析失败（HTML 过短/被拦截/结构变化）时不能返回空——否则 core 判定
  // chapters 为空报"没有可播放的分集"。播放只依赖 chapter.videoUrl 里的 sid，
  // 与 drama 元数据无关，所以用 id 构造最小 drama + 一个分集，保证能进播放。
  if (!d || !d.sourceId) {
    d = {
      id: dId(id), sourceId: id, title: id, name: id, number: id,
      cover: '', coverUrl: '', thumb: '', desc: '',
      source: SITE, detailUrl: BASE + '/v/' + id,
      totalEpisode: 1, episodeCount: 1, canPlay: loggedIn()
    };
  }
  // App 的 detail 契约要求返回 { drama, chapters }，而不是裸的 drama 对象。
  // javdb 每部片只有一个预告片分集，用一个 scheme 标记 sid，交给 resolveMedia 取流。
  var chapters = [];
  try {
    chapters.push({
      id: (typeof host.chapterId === 'function' ? host.chapterId(id, id) : dId(id) + ':1'),
      source: SITE,
      title: '预告片',
      currentEpisode: 1,
      videoUrl: JAVDB_PLAY_SCHEME + encodeURIComponent(id),
      referer: BASE + '/v/' + id,
      mediaType: 'm3u8'
    });
  } catch (e) {}
  return { drama: d, chapters: chapters };
}

/* ============================================================
 * 预告片取流
 * ============================================================ */

function resolveMedia(task) {
  // App 传的是 Task 对象 { dramaId, chapter:{videoUrl,...}, ... }；
  // videoUrl 是 detail 里写入的 javdb-preview://<sid>，从里面解出影片 id。
  var id = '';
  var cu = '';
  try {
    cu = String((task && task.chapter && task.chapter.videoUrl) || '');
    if (cu.indexOf(JAVDB_PLAY_SCHEME) === 0) {
      id = decodeURIComponent(cu.slice(JAVDB_PLAY_SCHEME.length));
    }
    if (!id && task && task.dramaId) id = String(task.dramaId).split(':').pop();
  } catch (e) {}
  if (!id && typeof task === 'string') {
    id = task.trim();
    if (id.indexOf(':') > 0) id = id.split(':').pop();
  }

  // 全分支诊断：每次 resolve 都覆盖写入，打开登录框看到的一定是「最后一次」真实结果。
  // 关键：之前只在成功分支写，失败分支不写 → 旧的「有值」记录掩盖了真正失败的那次。
  function setDiag(s) {
    try { if (typeof host.saveState === 'function') host.saveState('javdb_diag', s); } catch (e) {}
    try { if (typeof host.log === 'function') host.log('javdb diag: ' + s); } catch (e) {}
  }

  if (!id) {
    setDiag('NO_ID videoUrl=' + cu + ' task=' + safeJson(task));
    return { url: '', referer: '', message: '缺少影片 ID' };
  }

  var ck = cookieValue();
  if (!loggedIn()) {
    setDiag('NOT_LOGIN id=' + id + ' cookie=' + (ck ? ck.length : 0));
    return {
      url: '',
      referer: '',
      credentials: { cookie: ck, userAgent: UA, referer: BASE + '/', origin: BASE },
      message: '预告片需登入 JavDB 才能播放'
    };
  }

  var r = httpGet(BASE + '/v/' + id + '/preview_url', {
    'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Referer': BASE + '/v/' + id
  });

  var parsedProbe = extractPreviewUrl(r);
  var url = parsedProbe;

  if (!url) {
    setDiag('NO_PREVIEW id=' + id + ' len=' + (r ? r.length : 0) + ' parsed=(empty) raw=' + String(r || '').slice(0, 500));
    return {
      url: '',
      referer: '',
      credentials: { cookie: ck, userAgent: UA, referer: BASE + '/', origin: BASE },
      message: '此片暫無預告片'
    };
  }

  url = absUrl(url.replace(/\\\//g, '/'));
  // 真机测试中 preview_url 是在详情页发起的，分片防盗链用详情页 referer 最稳妥。
  var playReferer = BASE + '/v/' + id;
  setDiag('OK id=' + id + ' len=' + (r ? r.length : 0) + ' url=' + url);

  return {
    url: url,
    referer: playReferer,
    // origin 必须给出：Go 侧只有 ProviderMediaOrigin(media.URL)==credentials.Origin
    // 时才会附带 Cookie。缺了它，拉 m3u8 时无 Cookie → JavDB 返回 over18 验证页 → 无法播放。
    credentials: { cookie: ck, userAgent: UA, referer: playReferer, origin: BASE },
    message: ''
  };
}

/* ============================================================
 * 演员
 * ============================================================ */

function actressSlug(input) {
  if (!input) return '';
  if (typeof input === 'string') {
    var s = input.trim();
    if (s.indexOf(':') > 0) return s.split(':').pop();
    return s;
  }
  if (typeof input === 'object') {
    if (input.sourceId) return String(input.sourceId);
    if (input.id) return String(input.id).split(':').pop();
    if (input.slug) return String(input.slug);
  }
  return '';
}

function actresses(sourceId) {
  var id = String(sourceId || '').trim();
  if (id.indexOf(':') > 0) id = id.split(':').pop();
  if (!id) return [];

  var html = httpGet(BASE + '/v/' + id);
  if (!html) return [];

  var f = panelFields(html);
  var list = parseActors(f['演員'] || f['演员'] || '');

  var out = [];
  for (var i = 0; i < list.length; i++) {
    out.push({
      id: list[i].id,
      sourceId: list[i].sourceId,
      name: list[i].name,
      title: list[i].title,
      aliases: [],
      role: list[i].role,
      gender: list[i].gender,
      avatarUrl: list[i].avatarUrl,
      url: list[i].url,
      worksCount: 0,
      source: SITE
    });
  }
  return out;
}

function actressWorks(actress, page, filter) {
  var slug = actressSlug(actress);
  var p = parseInt(page, 10) || 1;
  if (p < 1) p = 1;
  if (!slug) {
    return { items: [], dramas: [], list: [], hasMore: false, page: p, totalPages: 0, degraded: true, warning: '缺少演員 ID' };
  }

  var sort = '';
  if (filter === 'release') sort = '0';
  else if (filter === 'views') sort = '2';

  var url = BASE + '/actors/' + slug;
  var qs = [];
  if (p > 1) qs.push('page=' + p);
  if (sort) qs.push('sort_type=' + sort);
  if (qs.length) url += '?' + qs.join('&');

  var html = httpGet(url);
  var r = listResult(html, p);

  if (!r.items.length && sort && !loggedIn()) {
    var fb = BASE + '/actors/' + slug + (p > 1 ? '?page=' + p : '');
    r = listResult(httpGet(fb), p);
    r.sortLocked = true;
    r.warning = r.items.length ? '排序需登入，已顯示預設順序' : '';
  }

  return r;
}

function actressInfo(actress) {
  var slug = actressSlug(actress);
  if (!slug) return {};
  var html = httpGet(BASE + '/actors/' + slug);
  if (!html) return {};

  var name = one(/<span class="actor-section-name">([\s\S]*?)<\/span>/i, html);
  if (!name) name = one(/<h2[^>]*>([\s\S]*?)<\/h2>/i, html);
  var avatar = one(/<img[^>]*class="[^"]*avatar[^"]*"[^>]*src="([^"]+)"/i, html);
  if (!avatar) avatar = one(/<img[^>]*src="([^"]+)"[^>]*class="[^"]*avatar/i, html);
  var meta = one(/<span class="meta">([\s\S]*?)<\/span>/i, html);
  var works = one(/<strong>([\d,]+)<\/strong>\s*部/, html);

  return {
    id: 'actress:' + slug,
    sourceId: slug,
    name: name || slug,
    title: name || slug,
    meta: meta || (works ? works + ' 部影片' : ''),
    avatarUrl: absUrl(avatar),
    url: BASE + '/actors/' + slug,
    source: SITE
  };
}

/* ============================================================
 * 搜索
 * ============================================================ */

function search(page, keyword) {
  // 参数顺序必须与 core 调用约定一致：core 传 (page, query)。
  // 旧版误写成 (keyword, page)，导致搜索词被当成页码、页码被当成搜索词——
  // 表现为搜番号时实际在搜数字（页码），返回一堆不相关结果，换源也因此匹配不到番号。
  var kw = String(keyword || '').trim();
  var p = parseInt(page, 10) || 1;
  if (p < 1) p = 1;
  if (!kw) return { items: [], dramas: [], list: [], page: p, hasMore: false, warning: '請輸入關鍵字' };

  if (!loggedIn()) {
    return needLoginResult('JavDB 搜尋需要登入，填上 Cookie 即可使用');
  }

  var url = BASE + '/search?q=' + encodeURIComponent(kw) + '&f=all';
  if (p > 1) url += '&page=' + p;

  var html = httpGet(url, {
    'X-Requested-With': 'XMLHttpRequest',
    'Referer': BASE + '/'
  });

  if (/openAuthModal\('signin'\)/.test(html.slice(0, 300))) {
    return needLoginResult('JavDB 搜尋需要登入');
  }

  return listResult(html, p);
}

function suggestions(keyword) {
  var kw = String(keyword || '').trim();
  if (!kw || !loggedIn()) return [];

  var r = httpGet(BASE + '/api/v1/advanced_search/suggestions?q=' + encodeURIComponent(kw), {
    'X-Requested-With': 'XMLHttpRequest',
    'Accept': 'application/json'
  });

  var out = [];
  try {
    var j = JSON.parse(r);
    var arr = (j && j.data) || [];
    if (Array.isArray(arr)) {
      for (var i = 0; i < arr.length; i++) {
        var v = typeof arr[i] === 'string' ? arr[i] : (arr[i].name || arr[i].value || '');
        if (v) out.push(String(v));
      }
    }
  } catch (e) {
    var re = /"name"\s*:\s*"([^"]+)"/g, m;
    while ((m = re.exec(r)) !== null) out.push(m[1]);
  }
  return out;
}

/* ============================================================
 * 刷剧流
 * ============================================================ */

var GENRES = [
  { id: 'home_feed', name: '推薦' },
  { id: 'find_drama', name: '發現' }
];

// 推荐刷剧主源：movies 有碼榜（日/週/月，t=censored）下方列表的预告片。
// 这三个榜单会随网站排名更新，不是固定内容，因此每页全部取上交错，
// 起始顺序按页轮转，让每次刷新的上屏顺序有变化；不再掺普通深页稀释榜单。
var PLAYBACK_RANKS = [
  BASE + '/rankings/movies?p=daily&t=censored',
  BASE + '/rankings/movies?p=weekly&t=censored',
  BASE + '/rankings/movies?p=monthly&t=censored'
];

function feedUrls(page) {
  var p = Math.max(1, parseInt(page, 10) || 1);
  var size = PLAYBACK_RANKS.length;
  var urls = [];
  for (var i = 0; i < size; i++) urls.push(PLAYBACK_RANKS[(p - 1 + i) % size]);
  return urls;
}

function validRecommendation(genre, cursor) {
  var g = genre || 'home_feed';
  for (var i = 0; i < GENRES.length; i++) {
    if (GENRES[i].id === g) return true;
  }
  return false;
}

function recommendations(genre, cursor, seen) {
  var g = genre || 'home_feed';
  if (!validRecommendation(g, cursor)) g = 'home_feed';

  var p = 1;
  if (cursor) {
    if (typeof cursor === 'object' && cursor.page) p = parseInt(cursor.page, 10) || 1;
    else if (typeof cursor === 'number') p = cursor;
    else if (typeof cursor === 'string' && /^\d+$/.test(cursor)) p = parseInt(cursor, 10);
  }
  if (p < 1) p = 1;

  var seenSet = {};
  if (seen && seen.length) {
    for (var i = 0; i < seen.length; i++) seenSet[String(seen[i])] = 1;
  }

  var items = [];
  var urls = feedUrls(p);
  var batches = [];
  var take = 22;

  // 刷剧流抓取诊断：记录每个 feed 页抓到的卡片数，定位空白是「被拦截」还是「结构不符」
  var feedDiag = [];
  for (var u = 0; u < urls.length; u++) {
    var fh = httpGet(urls[u]);
    var fcards = parseCards(fh);
    feedDiag.push(urls[u].replace(BASE, '') + '=>len' + (fh ? fh.length : 0) + ',cards' + fcards.length + ',over18=' + (/over18-modal|已滿18歲|respond=1/.test(fh || '') ? 'Y' : 'N'));
    batches.push(fcards.slice(0, take));
  }

  // 先广撒网收集全部卡片（本次调用内去重），暂不套 seen。
  // 关键修复(v2.0.10)：旧逻辑用 core 传来的 seen 硬过滤，一旦 seen 覆盖当前
  // feed 池的两页全部卡片，items 就变 0；core 拿到空不会报错，而是直接回退旧
  // 缓存（那条 title='javdb' 的占位卡）→ 表现就是「刷新也没用、一直刷不出来」。
  var pool = [];
  var localSeen = {};
  var maxLen = 0;
  for (var z = 0; z < batches.length; z++) {
    if (batches[z].length > maxLen) maxLen = batches[z].length;
  }
  for (var idx = 0; idx < maxLen; idx++) {
    for (var bi = 0; bi < batches.length; bi++) {
      var d = batches[bi][idx];
      if (!d || !d.sourceId) continue;
      if (localSeen[d.sourceId]) continue;
      localSeen[d.sourceId] = 1;
      pool.push(d);
    }
  }

  // 软 seen：优先给没看过的；如果全被 seen 覆盖，就放开 seen 用整池兜底，
  // 保证 recommendations 永不返回空（core 侧还有自己的 previous 去重兜底）。
  var freshItems = [];
  var allSeen = true;
  for (var k = 0; k < pool.length; k++) {
    var dd = pool[k];
    if (seenSet[dd.id] || seenSet[dd.sourceId]) continue;
    freshItems.push(dd);
    allSeen = false;
  }
  items = (pool.length && freshItems.length === 0) ? pool : freshItems;

  // 兜底二：若两页 feed 都没抓到卡片（被拦/结构变），复用已验证可用的目录页
  // catalogPage('/censored') 补位——首页就是用它刷出 REBD-1086 的。
  if (!items.length) {
    var cat = null;
    try { cat = catalogPage(p, 'censored', ''); } catch (e) {}
    if (cat && cat.items && cat.items.length) items = cat.items.slice(0, take);
    feedDiag.push('FALLBACK=catalog:' + (items.length) + 'cards');
  }

  try {
    if (typeof host.saveState === 'function') {
      host.saveState('javdb_feed_diag', 'p=' + p + ' pool=' + pool.length + ' seen=' + Object.keys(seenSet).length + ' fresh=' + freshItems.length + ' final=' + items.length + ' | ' + feedDiag.join(' | '));
    }
  } catch (e) {}

  // 只要有片源就持续 hasMore，交给 core 翻页拼接；空结果明确 false 避免误报。
  return {
    items: items,
    dramas: items,
    list: items,
    cursor: { page: p + 1, genre: g },
    hasMore: items.length > 0,
    page: p,
    totalPages: 999,
    degraded: false,
    warning: ''
  };
}

/* ============================================================
 * 账号（通用登录界面：粘贴 Cookie）
 * App 的登录 UI 只支持滑块验证码，javdb 用图形字母验证码无法配套，
 * 因此这里提供一个"粘贴已登录 Cookie"的入口：
 * 用户在浏览器登录 javdb 后，把整串 Cookie 粘进来，模块存到 saveState，
 * 之后 cookieValue() 优先读它，全局解锁预告片/无碼/搜索。
 * ============================================================ */

function accountConfig() {
  var active = cookieValue();
  var hint = '预告片走网页版取流：请在 Alook 登录 javdb.com 后，用底部菜单→工具箱→开发者工具→Cookies→拷贝，导出整串 Cookie 粘贴到下方保存（仅存本机，不写进插件）。注意 document.cookie 读不到 HttpOnly 的 _jdb_session，务必用 Cookies 工具导出。Cookie 需含 _jdb_session 才算登录成功。搜索/分类免登录；预告片需登录。留空并登录可清除登录态。';
  // 三处诊断：取流 / 详情抓取 / 刷剧流抓取，全部显示在登录框，便于真机一次定位
  try {
    if (typeof host.loadState === 'function') {
      var parts = [];
      var dDiag = host.loadState('javdb_diag');
      var fDiag = host.loadState('javdb_feed_diag');
      var detDiag = host.loadState('javdb_detail_diag');
      var cSample = host.loadState('javdb_card_sample');
      var catDiag = host.loadState('javdb_catalog_diag');
      if (dDiag) parts.push('【取流诊断】' + dDiag);
      if (detDiag) parts.push('【详情抓取】' + detDiag);
      if (catDiag) parts.push('【分类首卡】' + catDiag);
      if (fDiag) parts.push('【刷剧流抓取】' + fDiag);
      if (cSample) parts.push('【卡片样本】' + cSample);
      if (parts.length) hint = parts.join('\n\n') + '\n\n' + hint;
    }
  } catch (e) {}
  return {
    loggedIn: active !== '',
    name: active !== '' ? 'JavDB' : '',
    captcha: '',
    guest: true,
    hint: hint,
    fields: [
      {
        key: 'cookie',
        label: 'Cookie',
        type: 'multiline',
        hint: '_jdb_session=...; locale=zh; ...',
        required: false,
        maxLength: 8192
      }
    ]
  };
}

function account(command, input) {
  var cmd = String(command || '').trim().toLowerCase();
  var data = input && typeof input === 'object' ? input : {};
  if (cmd === '' || cmd === 'status') {
    return accountConfig();
  }
  if (cmd === 'login') {
    var cookie = String(data.cookie || '').trim();
    if (cookie === '') {
      try {
        if (host && typeof host.saveState === 'function') host.saveState(AUTH_STATE, CLEARED);
      } catch (e) {}
      return { loggedIn: false, name: '' };
    }
    if (cookie.length > 8192) throw new Error('Cookie 过长');
    try {
      if (host && typeof host.saveState === 'function') {
        host.saveState(AUTH_STATE, cookie);
      } else {
        throw new Error('当前环境不支持保存登录态');
      }
    } catch (e) {
      throw new Error('保存 Cookie 失败：' + (e && e.message ? e.message : e));
    }
    return { loggedIn: true, name: 'JavDB' };
  }
  if (cmd === 'logout') {
    try {
      if (host && typeof host.saveState === 'function') host.saveState(AUTH_STATE, CLEARED);
    } catch (e) {}
    return { loggedIn: false, name: '' };
  }
  throw new Error('不支持的应用操作');
}

/* ============================================================
 * 导出
 * ============================================================ */

module.exports = {
  validCategory: validCategory,
  categories: categories,
  catalogPage: catalogPage,
  search: search,
  suggestions: suggestions,
  detail: detail,
  resolveMedia: resolveMedia,
  actresses: actresses,
  actressWorks: actressWorks,
  actressInfo: actressInfo,
  validRecommendation: validRecommendation,
  recommendations: recommendations,
  rankingPage: rankingPage,
  rankingKinds: rankingKinds,
  account: account
};
