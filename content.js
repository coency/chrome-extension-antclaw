// content.js —— 统一多平台创作者数据中心提取
// 运行在已登录的抖音 / 微信视频号 / B 站创作者页面；B 站逻辑见 bilibili.js。
const pad2 = (n) => String(n).padStart(2, '0');
// YYYYMMDD -> YYYY.MM.DD（用于周度显示具体日期范围）
function fmtRange(yyyymmdd) { const s = String(yyyymmdd); return s.slice(0, 4) + '.' + s.slice(4, 6) + '.' + s.slice(6, 8); }

// 统计区间必须对齐到自然日：endTs 取区间最后一天的 00:00:00（平台前端同款）。
// 实测教训：把 endTs 改成 23:59:59 会让区间变成「30 天 23:59:59」，平台直接返回 300800 request failed。
// 「最后一天的数据是否被包含」需要与后台数字对比确认（见 README 的验证方法），不要凭猜改这里。
function monthInfo() { const n = new Date(); const y = n.getFullYear(), m = n.getMonth(); const py = m === 0 ? y - 1 : y, pm = m === 0 ? 11 : m - 1; const ymd = (d) => '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()); return { label: py + '年' + pad2(pm + 1) + '月', startTs: Math.floor(new Date(py, pm, 1).getTime() / 1000), endTs: Math.floor(new Date(py, pm + 1, 0).getTime() / 1000), startD: ymd(new Date(py, pm, 1)), endD: ymd(new Date(py, pm + 1, 0)) }; }
function isoWeek(d) { const dt = new Date(d.getFullYear(), d.getMonth(), d.getDate()); const day = (dt.getDay() + 6) % 7; dt.setDate(dt.getDate() - day + 3); const y = dt.getFullYear(); const jan4 = new Date(y, 0, 4); const j4 = (jan4.getDay() + 6) % 7; const w1 = new Date(jan4.getTime() - j4 * 86400000); return { year: y, week: 1 + Math.round((dt - w1) / (7 * 86400000)) }; }
function weekInfo() {
  const n = new Date(), day = n.getDate() - (n.getDay() + 6) % 7;
  // 本地时间在夏令时切换时可能一天不足或超过 24 小时。
  const prevMon = new Date(n.getFullYear(), n.getMonth(), day - 7);
  const prevSun = new Date(n.getFullYear(), n.getMonth(), day - 1);
  const iw = isoWeek(prevMon);
  const ymd = d => '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
  return {
    startTs: Math.floor(prevMon.getTime() / 1000), endTs: Math.floor(prevSun.getTime() / 1000),
    startD: ymd(prevMon), endD: ymd(prevSun), label: iw.year + '年' + iw.week + '周',
  };
}
function cDate(sec) { const d = new Date(sec * 1000); return '' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function cDateTimeS(sec) { const d = new Date(sec * 1000); return '' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()); }
function cDateYmd(sec) { const d = new Date(sec * 1000); return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()); }
// 统计数值必须可验证；缺失/异常与真实零值分开，不把部分有效数据冒充完整合计。
function metricNumber(raw, { integer = false, allowNegative = false } = {}) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()))) return '';
  const value = Number(raw);
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER && (allowNegative || value >= 0) && (!integer || Number.isSafeInteger(value)) ? value : '';
}
function channelsSum(series, { allowNegative = false } = {}) {
  if (!Array.isArray(series) || !series.length) return '';
  let total = 0;
  for (const raw of series) {
    const value = metricNumber(raw, { integer: true, allowNegative });
    if (value === '' || !Number.isSafeInteger(total + value)) return '';
    total += value;
  }
  return total;
}
function last(a) { return Array.isArray(a) ? a[a.length - 1] : undefined; }
// 缺失和异常不转换成 0。仅对响应中明确出现的异常指标汇总提示。
function metricReader(invalid) {
  return (raw, label, kind = 'count') => {
    const n = metricNumber(raw, { integer: kind === 'count' || kind === 'net', allowNegative: kind === 'net' });
    if (n === '' || (kind === 'percent' && n > 1)) {
      if (raw !== undefined) invalid.add(label);
      return '';
    }
    if (kind === 'percent') return (n * 100).toFixed(2) + '%';
    if (kind === 'seconds') return n.toFixed(2);
    if (kind === 'ms') return Math.floor(n / 1000);
    return n;
  };
}
function summaryTable(header, period, values) {
  return values.some(value => value !== '') ? toCsv([header, [period, ...values]]) : '';
}
function requireExport(summaryCsv, posts, warnings) {
  if (!summaryCsv && !posts.length) throw new Error([...warnings, '没有可导出的有效数据，请重试'].join('；'));
}
function workId(value) {
  if (typeof value === 'string') return value.trim() === '0' ? '' : value.trim();
  return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
}
// 抖音作品列表可能把 19 位标识和游标写成 JSON 数字。
// 在转换为 Number 前保留十进制原文。第二个分支跳过整个字符串，避免改写标题中的类似文本。
function parseDouyinWorkList(text) {
  const tokens = /"(?:id|item_id|aweme_id|max_cursor)"\s*:\s*([1-9]\d{15,})(?=\s*[,}])|"(?:[^"\\]|\\.)*"/g;
  const exact = text.replace(tokens, (token, digits) =>
    digits ? token.slice(0, -digits.length) + '"' + digits + '"' : token);
  return JSON.parse(exact);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQ_TIMEOUT_MS = 20000; // 单次请求超时（避免网络挂起让弹窗永远停在「提取中」）
// CSV 公式注入防护：只给「不是纯数字」的文本加前置 '，否则负数（如 粉丝净增 -3）会被写成 '-3
const PLAIN_NUM = /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?%?$/;
function esc(v) { v = String(v == null ? '' : v); if (/^[=+\-@\t\r]/.test(v) && !PLAIN_NUM.test(v)) v = "'" + v; return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function toCsv(rows) { return rows.map((r) => r.map(esc).join(',')).join('\n') + '\n'; }

// ================= 微信视频号 =================
async function axhr(url, opt, { shouldStop, parseText } = {}) {
  // 网络错误/超时重试；HTTP 错误（401/403/500）不再重试并给出明确提示；JSON 解析失败才重试。
  // 注意：此处不要引入名为 last 的变量，会遮蔽上面的全局工具函数 last()。
  for (let k = 0; k < 3; k++) {
    if (shouldStop?.()) throw new Error('登录已失效，取消重试');
    let r;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), REQ_TIMEOUT_MS);
    try {
      r = await fetch(url, Object.assign({ credentials: 'include' }, opt, { signal: ctl.signal }));
      // 必须 await 正文读取；fetch 在响应头到达时就会返回，此时仍可能超时。
      if (r.ok) return parseText ? parseText(await r.text()) : await r.json();
    } catch (e) {
      // 网络错误、正文读取超时或 JSON 解析失败，按相同的有限次数重试。
    } finally { clearTimeout(timer); }
    if (r && !r.ok) throw new Error('请求失败（HTTP ' + r.status + '）：请确认已登录对应平台后再操作');
    if (k < 2) await sleep(900);
  }
  throw new Error('请求失败：请确认已登录对应平台后再操作（若已登录请刷新页面重试）');
}
// 抖音接口返回 status_code!=0（如 8=用户未登录）时，视为登录失效，给出友好提示
function assertLogin(json) {
  if (json && json.status_code !== undefined && json.status_code !== 0) {
    if (json.status_code === 8) {
      const error = new Error('登录已失效，请先登录「抖音」后再操作（若已登录请刷新页面重试）');
      error.loginExpired = true;
      throw error;
    }
    throw new Error('抖音数据获取失败！错误码' + json.status_code + '：' + (json.status_msg || '') );
  }
}
// 读取视频号账号ID（finder id）：直接读页面 localStorage（内容脚本与页面同源，共享同一份 localStorage）
// 取值策略保持宽松（宁可拿到可疑值，也不要误报"登录已失效"）：
// ① finder_username 是账号标识，有值就直接采用（与原实现一致，只是多做了去空白/去引号）；
// ② 兜底扫描全部键，从值里提取「xxx@finder」形式的 token；
// ③ 再接受裸的 v2_xxxx 形态（无论长度），由调用方统一补 @finder。
const stripQ = (raw) => (raw == null ? '' : String(raw).trim().replace(/^["']|["']$/g, ''));
function findFinderToken(raw) {
  const s = stripQ(raw);
  if (!s) return '';
  const m = s.match(/[A-Za-z0-9_.\-]+@finder/);
  if (m) return m[0];
  if (/^v2_[0-9a-f]+$/i.test(s)) return s;
  return '';
}
async function readFinderId() {
  for (let k = 0; k < 4; k++) {
    try {
      let f = stripQ(localStorage.getItem('finder_username'));
      if (!f) { for (const kk of Object.keys(localStorage)) { const t = findFinderToken(localStorage.getItem(kk)); if (t) { f = t; break; } } }
      if (f) { f = f.endsWith('@finder') ? f : f + '@finder'; return f; }
    } catch (e) {}
    await sleep(700);
  }
  // 找不到时只打印键名（不打印值）作为线索，便于定位平台存储结构变化
  try { console.warn('[AntClaw] 未在 localStorage 找到视频号账号标识；键名含 finder 的项：', Object.keys(localStorage).filter((k) => /finder/i.test(k)), '；总键数：', Object.keys(localStorage).length); } catch (e) {}
  return '';
}
async function channelsExtract(period) {
  const scopeLabel = period === 'week' ? '周度' : '月度';
  const R = period === 'week' ? weekInfo() : monthInfo();
  let finderId = await readFinderId();
  if (finderId && !finderId.endsWith('@finder')) finderId = finderId + '@finder';
  if (!finderId) throw new Error('未找到视频号账号标识（finder id）：请确认当前浏览器已登录视频号助手，然后刷新该页面重试（F12 控制台会打印相关键名）');
  const body = { startTs: String(R.startTs), endTs: String(R.endTs), interval: 3, timestamp: String(Date.now()), _log_finder_uin: '', _log_finder_id: finderId, rawKeyBuff: '', pluginSessionId: null, scene: 7, reqScene: 7 };
  // 汇总/趋势接口：根路径 + 汇总页 _aid/_pageUrl
  const B = 'https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/statistic/';
  // 单篇作品列表接口：需走 /micro/statistic/ 路径 + 数据页 _aid/_pageUrl（此路径返回项里才带 4 个 wecom 企微统计字段）
  const MSB = 'https://channels.weixin.qq.com/micro/statistic/cgi-bin/mmfinderassistant-bin/statistic/';
  // 接口需带 _aid/_rid/_pageUrl；_aid 为视频号 Web 端常量，_rid 用页面同款「时间戳hex-随机hex」格式。
  const genRid = () => {
    try {
      const sec = Math.floor(Date.now() / 1000).toString(16);
      let rand = ''; for (let i = 0; i < 8; i++) rand += Math.floor(Math.random() * 16).toString(16);
      return sec + '-' + rand;
    } catch (e) { return Date.now().toString(16) + '-' + Math.random().toString(16).slice(2, 10); }
  };
  const vx = (path) => B + path + '?_aid=da29ffdb-3bcd-4c05-b4b7-591e3f4fb5ab&_rid=' + genRid() + '&_pageUrl=' + ('https:' + encodeURIComponent('//channels.weixin.qq.com/platform'));
  const vxMs = (path) => MSB + path + '?_aid=39c93393-93d1-4d89-93c2-5b7b85625be9&_rid=' + genRid() + '&_pageUrl=' + ('https:' + encodeURIComponent('//channels.weixin.qq.com/micro/statistic/post'));
  const post = await axhr(vx('new_post_total_data'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (post.errCode !== 0) {
    // 300333 / 300334 沿用原判断 = 登录 / 会话失效；300800 = 平台拒绝本次请求
    // （实测：区间参数不合法时返回 300800 request failed），不能再统一说成「登录已失效」误导排查。
    try { console.warn('[AntClaw] 视频号汇总接口 errCode=' + post.errCode + ' errMsg=' + (post.errMsg || '') + '，请求区间 ' + new Date(R.startTs * 1000).toLocaleString() + ' ~ ' + new Date(R.endTs * 1000).toLocaleString()); } catch (e) {}
    if (post.errCode === 300333 || post.errCode === 300334) throw new Error('登录已失效（汇总接口错误码' + post.errCode + (post.errMsg ? '：' + post.errMsg : '') + '），请先登录「视频号」后再操作（若已登录请刷新页面重试）');
    if (post.errCode === 300800) throw new Error('视频号汇总请求被平台拒绝（错误码300800：' + (post.errMsg || '') + '）：请刷新页面后重试；若持续出现，请把控制台 [AntClaw] 那行（含请求区间）发给我们');
    throw new Error('视频号数据获取失败！错误码' + post.errCode + '：' + (post.errMsg || '') );
  }
  const METRICS = [['browse', '播放量'], ['like', '朋友量'], ['fav', '点赞量'], ['comment', '评论量'], ['forward', '分享量']];
  const tabs = Array.isArray(post.data && post.data.dataByTabtype) ? post.data.dataByTabtype : [];
  const KNOWN_CH = ['推荐', '分享', '主页', '朋友♡', '订阅号消息', '关注'];
  // 总量只采用 totalData；渠道间可能重叠，不能作为缺失总量的替代值。
  const td = (post.data && post.data.totalData) || {};
  const total = {}; for (const [key] of METRICS) total[key] = channelsSum(td[key]);
  // 同名来源累加，未知来源并入「其他」。未返回或任一分项异常的来源留空。
  const groups = new Map();
  for (const tab of tabs) {
    const channel = KNOWN_CH.includes(tab && tab.tabTypeName) ? tab.tabTypeName : '其他';
    if (!groups.has(channel)) groups.set(channel, []);
    groups.get(channel).push(channelsSum(tab && tab.data && tab.data.browse));
  }
  const brk = {}; for (const channel of [...KNOWN_CH, '其他']) brk[channel] = channelsSum(groups.get(channel));
  const earlyWarns = [];
  const missingTotal = METRICS.filter(([key]) => total[key] === '').map(([, label]) => label);
  if (missingTotal.length) earlyWarns.push('汇总字段缺失或异常（' + missingTotal.join('、') + '），对应单元格留空');
  const missingSources = Object.keys(brk).filter((channel) => brk[channel] === '');
  if (missingSources.length) earlyWarns.push('播放来源缺失或异常（' + missingSources.join('、') + '），对应单元格留空');
  let fans = null, fansWarn = '';
  try {
    const f = await axhr(vx('fans_trend'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (f.errCode === 0 && f.data) {
      const d = f.data;
      // total[] 逐日累计且已含当日净增（Δtotal[i] === netAdd[i]），last(total) 即该周期末尾收盘值；
      // 不要再加 last(netAdd)，否则把最后一天净增重复算一遍。
      fans = { monthEnd: metricNumber(last(d.total), { integer: true }), netAdd: channelsSum(d.netAdd, { allowNegative: true }) };
      const missing = [];
      if (fans.netAdd === '') missing.push('关注者量');
      if (fans.monthEnd === '') missing.push('关注者总数');
      if (missing.length) fansWarn = missing.join(' / ') + '缺失或格式异常';
    } else if (f.errCode !== 0) {
      if (f.errCode === 300333 || f.errCode === 300334) fansWarn = '登录已失效（错误码' + f.errCode + '）';
      else if (f.errCode === 300800) fansWarn = '请求被平台拒绝（错误码300800：' + (f.errMsg || '') + '）';
      else fansWarn = '错误码' + f.errCode + '：' + (f.errMsg || '');
    } else { fansWarn = '接口未返回数据'; }
  } catch (e) { fansWarn = String((e && e.message) || e); }
  const summaryCsv = summaryTable(
    ['周期', '播放量', '推荐播放量', '分享播放量', '主页播放量', '朋友播放量', '订阅号消息播放量', '关注播放量', '其他播放量', '朋友量', '点赞量', '评论量', '分享量', '关注者量', '关注者总数'],
    R.label, [total.browse, brk['推荐'], brk['分享'], brk['主页'], brk['朋友♡'], brk['订阅号消息'], brk['关注'], brk['其他'],
      total.like, total.fav, total.comment, total.forward, fans ? fans.netAdd : '', fans ? fans.monthEnd : '']);
  const all = [], seen = new Set(), invalid = new Set();
  let invalidTimes = 0;
  let postWarn = '', expected = null, duplicates = 0, unidentified = 0, stalled = 0;
  try {
    for (let page = 1; page <= 50; page++) {
      const j = await axhr(vxMs('post_list'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pageSize: 100, currentPage: page, sort: 'create_time', order: 'desc', startTime: String(R.startTs), endTime: String(R.endTs), timestamp: String(Date.now()), _log_finder_uin: '', _log_finder_id: finderId, rawKeyBuff: '', pluginSessionId: null, scene: 7, reqScene: 7 }) });
      if (j.errCode !== 0) {
        if (j.errCode === 300333 || j.errCode === 300334) throw new Error('登录已失效（单篇接口错误码' + j.errCode + (j.errMsg ? '：' + j.errMsg : '') + '），请先登录「视频号」后再操作（若已登录请刷新页面重试）');
        if (j.errCode === 300800) throw new Error('视频号单篇请求被平台拒绝（错误码300800：' + (j.errMsg || '') + '）：请刷新页面后重试');
        throw new Error('视频号单篇数据获取失败！错误码' + j.errCode + '：' + (j.errMsg || '') );
      }
      const d = j.data;
      if (!Array.isArray(d?.list)) throw new Error('作品列表格式异常');
      if (d.totalCount != null) {
        const count = metricNumber(d.totalCount, { integer: true });
        if (count === '' || count < d.list.length || (expected !== null && expected !== count)) throw new Error('作品总数异常或发生变化');
        expected = count;
      }
      const before = all.length;
      for (const it of d.list) {
        const published = metricNumber(it?.createTime, { integer: true });
        if (!published || published >= 1e11) {
          invalidTimes++;
          continue;
        }
        // 多件作品可以同秒发布，缺少可靠标识时保留记录并提示，避免误合并。
        const id = workId(it.objectId);
        if (!id) unidentified++;
        else if (seen.has(id)) { duplicates++; continue; }
        else seen.add(id);
        all.push(it);
      }
      if (expected !== null && all.length > expected) throw new Error('作品数量超出总数');
      if (all.length === expected) break;
      if (!d.list.length) {
        if (expected !== null) throw new Error('未达到作品总数就返回空页');
        break;
      }
      stalled = all.length === before ? stalled + 1 : 0;
      if (stalled >= 2) throw new Error('连续分页未取得新作品');
      if (page === 50) throw new Error('达到 50 页上限');
      await sleep(600);
    }
  } catch (e) { postWarn = String(e?.message || e); }

  const read = metricReader(invalid);
  const posts = all.map((it, i) => {
    const m = it.desc?.media?.[0] || {};
    const coverUrl = m.coverUrl || m.fullCoverUrl || m.thumbUrl || '';
    return {
      publish: cDate(it.createTime), durationSec: metricNumber(m.videoPlayLen), plays: read(it.readCount, '播放量'),
      fullRate: read(it.fullPlayRate, '完播率', 'percent'), avgPlay: read(it.avgPlayTimeSec, '平均播放时长', 'seconds'),
      friends: read(it.likeCount, '朋友量'), likes: read(it.favCount, '点赞量'), comments: read(it.commentCount, '评论量'),
      shares: read(it.forwardAggregationCount, '分享量'), follows: read(it.followCount, '关注量'),
      wclick: read(it.wecomLinkClickCount, '企微点击次数'), wuv: read(it.wecomLinkClickUv, '企微点击人数'),
      wadd: read(it.wecomContactAddCount, '添加通讯录次数'), wadduv: read(it.wecomContactAddUv, '添加通讯录人数'),
      coverUrl, coverFileName: coverUrl ? String(i + 1).padStart(2, '0') + '_' + it.createTime + '.jpg' : '',
    };
  });
  const postCsv = !posts.length ? '' : toCsv([['发布日期', '封面', '作品时长', '播放量', '完播率', '平均播放时长', '朋友量', '点赞量', '评论量', '分享量', '关注量', '企微点击次数', '企微点击人数', '添加通讯录次数', '添加通讯录人数']].concat(posts.map((p) => [p.publish, p.coverFileName, p.durationSec, p.plays, p.fullRate, p.avgPlay, p.friends, p.likes, p.comments, p.shares, p.follows, p.wclick, p.wuv, p.wadd, p.wadduv])));
  // 汇总各段警告：关注者字段独立留空并提示，避免将缺失误解为本期零增长。
  const warns = [].concat(earlyWarns);
  if (fansWarn) warns.push('关注者数据不完整（' + fansWarn + '），缺失或异常单元格留空');
  const missingDurations = posts.filter((p) => p.durationSec === '' || p.avgPlay === '').length;
  if (missingDurations) warns.push(missingDurations + ' 篇作品的时长或平均播放时长缺失或异常，对应单元格留空');
  if (duplicates) warns.push('已去重 ' + duplicates + ' 条重复作品，请核对数量');
  if (invalidTimes) warns.push(invalidTimes + ' 条作品发布时间异常，已跳过，列表可能不完整');
  if (unidentified) warns.push(unidentified + ' 篇作品缺少可靠标识，未参与去重，列表可能不完整，请核对数量');
  if (!summaryCsv) warns.push('汇总数据不可用');
  if (invalid.size) warns.push('作品指标异常（' + [...invalid].join('、') + '），对应单元格留空');
  if (postWarn) warns.push('单篇获取失败，列表可能不完整，已保留 ' + posts.length + ' 篇（' + postWarn + '）');
  requireExport(summaryCsv, posts, warns);
  return { platform: '视频号', scopeLabel, periodName: R.label, period: R.label, rangeText: fmtRange(R.startD) + '-' + fmtRange(R.endD), summaryCsv, postCsv, posts, coverFolder: R.label + '_' + scopeLabel + '作品封面', count: posts.length, warning: warns.join('；') };
}

// ================= 抖音 =================
// 并发池：同时最多跑 limit 个任务，结果按原顺序返回。
async function pMap(limit, items, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); } };
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}
// 只有 items 是作品列表。aweme_list 用于补时长，允许乱序、跨页或两个 ID 不同。
function linkDouyinDurations(byId, media) {
  let unmatched = 0, itemMatches = 0, awemeMatches = 0, durationValues = 0;
  const conflicts = new Set();
  for (const row of media) {
    const direct = byId.get(row.itemId), alternate = byId.get(row.awemeId);
    if (direct && alternate && direct !== alternate) {
      conflicts.add(direct);
      conflicts.add(alternate);
      continue;
    }
    const match = direct || alternate;
    if (!match) { unmatched++; continue; }
    if (direct) itemMatches++;
    if (alternate) awemeMatches++;
    const ms = metricNumber(row.duration);
    if (ms === '') continue;
    durationValues++;
    if (match.durationMs !== undefined && match.durationMs !== ms) conflicts.add(match);
    else match.durationMs = ms;
  }
  for (const entry of conflicts) delete entry.durationMs;
  return { unmatched, itemMatches, awemeMatches, durationValues };
}

async function douyinExtract(period, concurrency) {
  const scopeLabel = period === 'week' ? '周度' : '月度';
  const R = period === 'week' ? weekInfo() : monthInfo();
  const B = 'https://creator.douyin.com/janus/douyin/creator/data/';
  // 统计区间由 date_range 决定（实测：recent_days 取 1/7/30/365 返回值完全一致，不影响结果）；
  // recent_days 仅用于与前端请求形态保持一致，不要用它来推导周期。
  const dashBody = { recent_days: 30, date_range: { start_date: R.startD, end_date: R.endD } };
  const dashJson = await axhr(B + 'overview/dashboard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(dashBody) });
  assertLogin(dashJson);
  const dash = Array.isArray(dashJson.metrics) ? dashJson.metrics : [];
  const dr = encodeURIComponent(JSON.stringify({ start_date: R.startD, end_date: R.endD }));
  const warnNotes = [], invalid = new Set();
  const read = metricReader(invalid);
  let fans = [], loginExpired = false;
  try {
    const fansJson = await axhr(B + 'overview/dashboard/fans?recent_days=7&date_range=' + dr);
    assertLogin(fansJson);
    fans = Array.isArray(fansJson.metrics) ? fansJson.metrics : [];
    if (!fans.length) warnNotes.push('粉丝指标为空，对应列留空');
  } catch (e) {
    loginExpired = !!e.loginExpired;
    warnNotes.push('粉丝指标获取失败，对应列留空（' + e.message + '）');
  }
  if (!dash.length) warnNotes.push('汇总接口未返回任何指标');
  const fields = [
    ['投稿量', 'publish_cnt'], ['主页访问', 'homepage_view_cnt'], ['总播放量', 'play_cnt'],
    ['总点赞量', 'digg_cnt'], ['总评论量', 'comment_cnt'], ['总分享量', 'share_count'],
    ['5秒完播率', 'completion_rate_5s', 'percent'], ['2秒跳出率', 'bounce_rate_2s', 'percent'],
    ['封面点击率', 'cover_click_ratio', 'percent'], ['平均播放时长', 'avg_view_second', 'seconds'],
  ];
  const fanFields = [
    ['粉丝净增', 'net_fans_cnt', 'net'], ['吸粉量', 'new_fans_cnt'], ['脱粉量', 'cancel_fans_cnt'],
    ['回访粉丝量', 'home_view_fans_cnt'], ['总粉丝量', 'total_fans_cnt'],
  ];
  const values = (columns, data) => columns.map(([label, key, kind]) => {
    const value = data.find(x => x && x.english_metric_name === key);
    return read(value?.metric_value, label, kind);
  });
  const summaryCsv = summaryTable(['周期', ...fields.concat(fanFields).map(([label]) => label)], R.label,
    [...values(fields, dash), ...values(fanFields, fans)]);

  // 保留每一页已确认的作品。列表中断仍能生成明细，登录过期后不再发起新请求。
  const byId = new Map(), media = [], cursors = new Set(['0']);
  let cursor = 0, duplicates = 0, missingIds = 0, missingDates = 0, absentIds = 0;
  try {
    for (let page = 1; !loginExpired && page <= 200; page++) {
      const url = 'https://creator.douyin.com/janus/douyin/creator/pc/work_list?status=0&count=40&max_cursor=' + encodeURIComponent(cursor) + '&scene=star_atlas&device_platform=android&aid=1128';
      const j = await axhr(url, undefined, { parseText: parseDouyinWorkList });
      assertLogin(j);
      if (!j || (!Array.isArray(j.items) && !Array.isArray(j.aweme_list)) ||
          (j.items != null && !Array.isArray(j.items)) || (j.aweme_list != null && !Array.isArray(j.aweme_list))) {
        throw new Error('作品列表格式异常');
      }
      const its = j.items || [], aws = j.aweme_list || [];
      for (const it of its) {
        const id = workId(it?.id);
        if (!id) {
          missingIds++;
          if (it?.id == null) absentIds++;
          continue;
        }
        if (byId.has(id)) duplicates++;
        else byId.set(id, { id, item: it });
      }
      for (const aw of aws) {
        media.push({ itemId: workId(aw?.item_id), awemeId: workId(aw?.aweme_id), duration: aw?.duration });
      }
      if (j.has_more === false || j.has_more === 0 || j.has_more === '0') break;
      if (j.has_more !== true && j.has_more !== 1 && j.has_more !== '1') throw new Error('缺少有效的分页结束标记');
      if (its.length && its.every(it => it?.create_time > 0 && cDateYmd(it.create_time) < R.startD)) break;
      if (page === 200) throw new Error('达到 200 页上限');
      const next = j.max_cursor;
      if ((typeof next !== 'number' && typeof next !== 'string') || !String(next).trim() || cursors.has(String(next))) {
        throw new Error('作品列表分页游标未推进或重复');
      }
      cursor = next;
      cursors.add(String(cursor));
      await sleep(600);
    }
  } catch (e) {
    loginExpired = !!e.loginExpired;
    warnNotes.push('作品列表获取失败，列表可能不完整，已取得的作品仍可导出（' + e.message + '）');
  }
  if (duplicates) warnNotes.push('已去重 ' + duplicates + ' 条重复作品；分页期间列表可能发生变化，请核对作品数量');
  if (missingIds) warnNotes.push(missingIds + ' 条作品缺少有效 ID，已跳过（列表中 ID 未返回 ' + absentIds + ' 条，格式异常 ' + (missingIds - absentIds) + ' 条，尚未按发布时间筛选）');
  const { unmatched, itemMatches, awemeMatches, durationValues } = linkDouyinDurations(byId, media);
  if (unmatched) warnNotes.push('列表中有 ' + unmatched + ' 条时长记录未匹配作品基础信息，未用于统计，作品列表可能不完整');
  const metas = [...byId.values()].filter(({ item }) => {
    const seconds = metricNumber(item?.create_time, { integer: true });
    if (!seconds || seconds >= 1e11) { missingDates++; return false; }
    const day = cDateYmd(seconds);
    return day >= R.startD && day <= R.endD;
  }).sort((a, b) => b.item.create_time - a.item.create_time);
  if (missingDates) warnNotes.push(missingDates + ' 条作品缺少有效发布时间，无法判断是否属于本期');
  const noDuration = metas.filter(entry => entry.durationMs === undefined).length;
  if (noDuration && media.length) {
    warnNotes.push('本期 ' + noDuration + ' 篇作品无法确认时长，对应单元格留空');
    warnNotes.push('全部分页共 ' + byId.size + ' 条作品、' + media.length + ' 条媒体记录，item_id 匹配 ' + itemMatches + ' 条，aweme_id 匹配 ' + awemeMatches + ' 条，匹配到有效时长 ' + durationValues + ' 条');
  }

  const srcName = k => ({ homepage_hot: '推荐页', familiar: '朋友页', follow: '关注页', homepage: '个人主页', search: '搜索' }[k] || k);
  const singleHeader = ['作品标题', '发布日期', '封面', '作品时长', '播放量', '点赞量', '评论量', '分享量', '收藏量', '弹幕量', '完播率', '5秒完播率', '2秒跳出率', '平均播放时长', '涨粉量', '脱粉量', '粉丝播放占比', '最大流量来源', '搜索关键词'];
  const details = {
    source: { path: 'item/play/source?aid=2906&item_id=', label: '最大流量来源', failed: 0, skipped: 0 },
    keywords: { path: 'item_analysis/search/keyword?aid=2906&id=', label: '搜索关键词', failed: 0, skipped: 0 },
  };
  async function supplement(field, id, parse) {
    if (loginExpired) { field.skipped++; return ''; }
    try {
      const json = await axhr(B + field.path + encodeURIComponent(id), undefined, { shouldStop: () => loginExpired });
      assertLogin(json);
      return parse(json);
    } catch (e) {
      if (e.loginExpired) loginExpired = true;
      field.failed++;
      return '';
    }
  }
  const C = Math.max(1, Math.min(10, concurrency || 4));
  const posts = await pMap(C, metas, async ({ item: cur, id, durationMs }, i) => {
    const m = cur.metrics || {};
    const cover = Array.isArray(cur.cover) ? cur.cover[0] : cur.cover;
    const coverUrl = cover?.url_list?.[0] || '';
    const maxSrc = await supplement(details.source, id, data => {
      const arr = Array.isArray(data.play_source) ? data.play_source : [];
      arr.sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0));
      return arr.length ? srcName(arr[0].key) : '';
    });
    const kw = await supplement(details.keywords, id, data => {
      const words = (Array.isArray(data.inspire_search) ? data.inspire_search : []).concat(Array.isArray(data.show_from) ? data.show_from : []);
      return words.map(x => typeof x === 'string' ? x : x && (x.keyword || x.word || x.content || x.search_word || x.name)).filter(Boolean).join(', ') || '暂无数据';
    });
    const avg = read(m.avg_view_second, '平均播放时长', 'seconds');
    return {
      publish: cDateTimeS(cur.create_time), duration: read(durationMs, '作品时长', 'ms'),
      title: String(cur.description || '').replace(/\s+/g, ' ').slice(0, 200),
      plays: read(m.view_count, '播放量'), digg: read(m.like_count, '点赞量'), comment: read(m.comment_count, '评论量'),
      share: read(m.share_count, '分享量'), collect: read(m.favorite_count, '收藏量'), danmaku: read(m.danmaku_count, '弹幕量'),
      finish: read(m.completion_rate, '完播率', 'percent'), f5: read(m.completion_rate_5s, '5秒完播率', 'percent'),
      bounce2s: read(m.bounce_rate_2s, '2秒跳出率', 'percent'), avgPlay: avg === '' ? '' : String(Number(avg)),
      absorb: read(m.subscribe_count, '涨粉量'), forfeit: read(m.unsubscribe_count, '脱粉量'),
      fanShare: read(m.fan_view_proportion, '粉丝播放占比', 'percent'), maxSrc, kw, coverUrl,
      coverFileName: coverUrl ? String(i + 1).padStart(2, '0') + '_' + id + '.jpg' : '',
    };
  });
  const postCsv = !posts.length ? '' : toCsv([singleHeader, ...posts.map(p => [
    p.title, p.publish, p.coverFileName, p.duration, p.plays, p.digg, p.comment, p.share, p.collect, p.danmaku,
    p.finish, p.f5, p.bounce2s, p.avgPlay, p.absorb, p.forfeit, p.fanShare, p.maxSrc, p.kw,
  ])]);
  for (const field of Object.values(details)) {
    if (field.failed) warnNotes.push('「' + field.label + '」有 ' + field.failed + ' 篇获取失败');
    if (field.skipped) warnNotes.push('「' + field.label + '」跳过 ' + field.skipped + ' 篇');
  }
  if (loginExpired) warnNotes.push('登录失效，已停止后续请求，请刷新页面后重试');
  if (invalid.size) warnNotes.push('指标异常（' + [...invalid].join('、') + '），对应单元格留空');
  if (!summaryCsv) warnNotes.push('汇总数据不可用');
  requireExport(summaryCsv, posts, warnNotes);
  return { platform: '抖音', scopeLabel, periodName: R.label, period: R.label, rangeText: fmtRange(R.startD) + '-' + fmtRange(R.endD), summaryCsv, postCsv, posts, coverFolder: R.label + '_' + scopeLabel + '作品封面', count: posts.length, warning: warnNotes.join('；') };
}

// 页面内同步拦截重复消息；后台负责跨标签页互斥、冷却及结果持久化。
let extractionActive = false;
let activeTaskId = null;
function startHeartbeat(taskId) {
  let timer, stopped = false;
  const beat = async () => {
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'extractionHeartbeat', taskId });
      if (reply && !reply.ok) return;
    } catch (e) { /* 短暂的后台重启不应终止任务。 */ }
    if (!stopped) timer = setTimeout(beat, 60000);
  };
  timer = setTimeout(beat, 60000);
  return () => { stopped = true; clearTimeout(timer); };
}
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'checkExtraction') {
    sendResponse({ active: extractionActive && (activeTaskId === null || msg.taskId === activeTaskId) });
    return;
  }
  if (msg && msg.type === 'extract') {
    const platform = msg.platform || '抖音';
    const period = msg.period || 'month';
    if (!['抖音', '视频号', '哔哩哔哩'].includes(platform)) {
      sendResponse({ ok: false, error: '该平台暂未接入' }); return;
    }
    if (extractionActive) { sendResponse({ ok: false, busy: true, error: '已有提取任务正在运行，请等待完成' }); return; }
    extractionActive = true;
    (async () => {
      try {
        const started = await chrome.runtime.sendMessage({ type: 'beginExtraction', platform, period });
        if (!started || !started.ok) { sendResponse(started || { ok: false, error: '无法启动提取任务' }); return; }
        activeTaskId = started.taskId;
        const stopHeartbeat = startHeartbeat(started.taskId);
        let outcome;
        try {
          const data = platform === '视频号' ? await channelsExtract(period)
            : platform === '哔哩哔哩' ? await bilibiliExtract(period)
            : await douyinExtract(period, msg.concurrency);
          outcome = { data };
        } catch (e) { outcome = { error: String((e && e.message) || e) }; }
        finally { stopHeartbeat(); }
        const result = await chrome.runtime.sendMessage({ type: 'endExtraction', taskId: started.taskId, ...outcome });
        sendResponse(result || { ok: false, error: '无法保存提取结果，请重新打开扩展检查状态' });
      } catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      finally { activeTaskId = null; extractionActive = false; }
    })();
    return true;
  }
  if (msg && msg.type === 'ping') { sendResponse({ ok: true }); return; }
});
