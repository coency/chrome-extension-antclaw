const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}
function storage(initial = {}) {
  const state = structuredClone(initial);
  return {
    state,
    async get(keys) { return Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map((key) => [key, structuredClone(state[key])])); },
    async set(value) { Object.assign(state, structuredClone(value)); },
  };
}
function background(local = storage()) {
  let listener;
  const events = [], notifications = [], tabs = {};
  const context = vm.createContext({
    crypto: { randomUUID }, Date, setTimeout: () => 1,
    chrome: {
      storage: { local },
      tabs: {
        onRemoved: { addListener(fn) { tabs.removed = fn; } },
        onUpdated: { addListener(fn) { tabs.updated = fn; } },
        async sendMessage() { return { active: tabs.active }; },
      },
      runtime: {
        onMessage: { addListener(fn) { listener = fn; } },
        async sendMessage(message) { events.push({ message, state: structuredClone(local.state) }); },
        getURL: (file) => file,
      },
      notifications: { create(options, callback) { notifications.push(options); callback('notification'); } },
    },
  });
  vm.runInContext(source('background.js'), context);
  const send = (message, tabId = 1) => new Promise((resolve) => {
    if (listener(message, { tab: { id: tabId } }, resolve) !== true) resolve({ ok: false });
  });
  return { local, send, events, notifications, tabs };
}
function content(sendMessage = async () => {}, overrides = {}) {
  let listener;
  const context = vm.createContext({
    Date, console, AbortController, setTimeout, clearTimeout, ...overrides,
    chrome: { runtime: { sendMessage, onMessage: { addListener(fn) { listener = fn; } } } },
  });
  vm.runInContext(source('content.js'), context);
  return { context, send: (message) => new Promise((resolve) => listener(message, {}, resolve)) };
}
function popup(local, overrides = {}) {
  let listener, intervalId = 0;
  const intervals = new Map();
  const elements = Object.fromEntries(['platform', 'period', 'extract', 'csv', 'postCsv', 'zipCover', 'status', 'result'].map((id) => [id, {
    value: id === 'platform' ? '抖音' : 'month', disabled: false, textContent: '', className: '', events: {},
    addEventListener(event, fn) { this.events[event] = fn; },
  }]));
  const context = vm.createContext({
    Date, URL, Blob, TextEncoder, AbortController, setTimeout, clearTimeout,
    setInterval(fn) { intervals.set(++intervalId, fn); return intervalId; },
    clearInterval(id) { intervals.delete(id); },
    document: { getElementById: (id) => elements[id] },
    chrome: {
      storage: { local },
      runtime: { onMessage: { addListener(fn) { listener = fn; } } },
      downloads: { onChanged: { addListener() {} } },
      tabs: { query: (_, callback) => callback([{ id: 1, url: 'https://creator.douyin.com/' }]), ...overrides },
    },
  });
  vm.runInContext(source('popup.js'), context);
  return { context, elements, intervals, event: (message) => listener(message, {}, () => {}) };
}
const begin = { type: 'beginExtraction', platform: '抖音', period: 'month' };
const sample = { platform: '抖音', scopeLabel: '月度', period: '2026年09月', count: 1, posts: [{}], summaryCsv: 'csv', postCsv: 'csv' };

for (const code of [8, 1001]) {
  test(`抖音明细业务错误 ${code} 保留作品并提示失败`, async () => {
    const { context } = content();
    context.errorCode = code;
    context.item = { id: '123', description: 'test', metrics: {}, create_time: Math.floor(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15).getTime() / 1000) };
    vm.runInContext(`axhr = async url => url.includes('work_list')
      ? {status_code: 0, items: [item], has_more: false}
      : url.includes('/item/') || url.includes('/item_analysis/')
        ? {status_code: errorCode, status_msg: 'failure'}
        : {status_code: 0, metrics: [{english_metric_name: 'play_cnt', metric_value: 1}]}`, context);
    const result = await vm.runInContext('douyinExtract("month", 4)', context);
    assert.equal(result.count, 1);
    assert.equal(result.posts[0].kw, '');
    assert.match(result.warning, /最大流量来源.*1 篇获取失败/);
    assert.match(result.warning, code === 8 ? /搜索关键词.*跳过 1 篇/ : /搜索关键词.*1 篇获取失败/);
    assert.equal(result.warning.includes('登录失效'), code === 8);
  });
}

test('正常空明细仍显示暂无数据，不误报接口失败', async () => {
  const { context } = content();
  context.item = { id: '123', metrics: {}, create_time: Math.floor(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 15).getTime() / 1000) };
  vm.runInContext(`axhr = async url => url.includes('work_list')
    ? {status_code: 0, items: [item], has_more: false}
    : {status_code: 0, metrics: [{english_metric_name: 'play_cnt', metric_value: 1}]}`, context);
  const result = await vm.runInContext('douyinExtract("month", 4)', context);
  assert.equal(result.posts[0].kw, '暂无数据');
  assert.equal(result.warning, '');
});

test('不同标签页同时启动时只有一个任务获准，后台重启后锁仍有效', async () => {
  const bg = background();
  const results = await Promise.all([bg.send(begin, 1), bg.send({ ...begin, platform: '视频号' }, 2)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.busy).length, 1);
  const restarted = background(bg.local);
  assert.equal((await restarted.send(begin, 3)).busy, true);
});

test('成功结果先保存再广播，成功冷却不能通过重新打开或换标签页绕过', async () => {
  const bg = background();
  const { taskId } = await bg.send(begin);
  const result = await bg.send({ type: 'endExtraction', taskId, data: sample });
  assert.equal(result.ok, true);
  assert.equal(bg.events[0].message.type, 'extractDone');
  assert.equal(bg.events[0].state.running, false);
  assert.equal(bg.events[0].state.lastResult.count, 1);
  assert.equal(bg.local.state.lastError, null);
  assert.ok((await bg.send(begin, 2)).cooldown > 0);
  assert.equal((await bg.send({ ...begin, platform: '视频号' }, 2)).ok, true);
});

test('失败原因先保存再广播，保留上次成功结果并执行失败冷却', async () => {
  const bg = background(storage({ lastResult: sample }));
  const { taskId } = await bg.send(begin);
  const result = await bg.send({ type: 'endExtraction', taskId, error: '登录已失效' });
  assert.equal(result.ok, false);
  assert.equal(bg.events[0].message.type, 'extractFailed');
  assert.equal(bg.events[0].state.running, false);
  assert.equal(bg.events[0].state.lastError.message, '登录已失效');
  assert.equal(bg.local.state.lastResult.count, 1);
  assert.match(bg.notifications[0].message, /提取失败/);
  assert.ok((await bg.send(begin)).cooldown > 0);
});

test('过期任务的完成消息不能覆盖新任务或解锁', async () => {
  const bg = background();
  const old = await bg.send(begin);
  bg.local.state.runningAt = Date.now() - 31 * 60 * 1000;
  const current = await bg.send(begin, 2);
  assert.equal(current.ok, true);
  assert.equal((await bg.send({ type: 'endExtraction', taskId: old.taskId, data: sample })).ok, false);
  assert.equal(bg.local.state.runningId, current.taskId);
  assert.equal(bg.local.state.running, true);
  assert.equal(bg.events.length, 0);
});

test('结果存储失败仍释放锁并向当前弹窗返回可下载结果及警告', async () => {
  const local = storage();
  const set = local.set;
  local.set = async (value) => { if (value.lastResult) throw new Error('quota'); await set(value); };
  const bg = background(local);
  const { taskId } = await bg.send(begin);
  const result = await bg.send({ type: 'endExtraction', taskId, data: structuredClone(sample) });
  assert.equal(result.ok, true);
  assert.match(result.data.warning, /存储失败.*quota/);
  assert.equal(local.state.running, false);
  assert.match(local.state.lastError.message, /存储失败/);
});

test('内容脚本同步拦截重复请求，并将提取失败交给后台保存', async () => {
  const bg = background();
  const page = content((msg) => bg.send(msg));
  const pending = deferred();
  page.context.work = pending.promise;
  vm.runInContext('douyinExtract = async () => { await work; throw new Error("network failure"); }', page.context);
  const first = page.send({ type: 'extract', platform: '抖音' });
  const second = await page.send({ type: 'extract', platform: '抖音' });
  assert.equal(second.busy, true);
  pending.resolve();
  assert.equal((await first).error, 'network failure');
  assert.equal(bg.local.state.lastError.message, 'network failure');
  assert.equal(vm.runInContext('extractionActive', page.context), false);
});

test('未接入平台不会留下运行状态', async () => {
  const bg = background();
  const page = content((msg) => bg.send(msg));
  assert.equal((await page.send({ type: 'extract', platform: '未接入平台' })).ok, false);
  assert.equal(bg.local.state.running, undefined);
});

test('恢复运行中的任务时锁定选择器，切换事件不能重新启用提取', async () => {
  const ui = popup(storage({ running: true, runningPlatform: '抖音', runningAt: Date.now() }));
  await tick();
  assert.equal(ui.elements.extract.disabled, true);
  assert.equal(ui.elements.platform.disabled, true);
  assert.equal(ui.elements.period.disabled, true);
  ui.elements.period.value = 'week';
  ui.elements.period.events.change();
  await tick();
  assert.equal(ui.elements.extract.disabled, true);
  assert.match(ui.elements.status.textContent, /提取中/);
});

test('重新打开的弹窗接到失败广播后退出提取中，显示持久化错误', async () => {
  const local = storage({ running: true, runningPlatform: '抖音', runningAt: Date.now(), lastResult: sample });
  const ui = popup(local);
  await tick();
  await local.set({ running: false, lastError: { platform: '抖音', period: 'week', message: '登录已失效', at: Date.now() } });
  ui.event({ type: 'extractFailed' });
  await tick();
  assert.match(ui.elements.status.textContent, /提取失败！登录已失效/);
  assert.equal(ui.elements.status.className, 'err');
  assert.equal(ui.elements.period.disabled, false);
  assert.equal(ui.elements.period.value, 'week');
  assert.equal(ui.elements.csv.disabled, true);
  assert.equal(ui.elements.extract.disabled, true); // 5 秒失败冷却
  for (let i = 0; i < 5; i++) for (const fn of [...ui.intervals.values()]) fn();
  assert.equal(ui.elements.extract.disabled, false);
  const reopened = popup(local);
  await tick();
  assert.match(reopened.elements.status.textContent, /登录已失效/);
});

test('恢复运行中的弹窗收到成功广播后可下载结果', async () => {
  const local = storage({ running: true, runningPlatform: '抖音', runningAt: Date.now() });
  const ui = popup(local);
  await tick();
  await local.set({ running: false, lastResult: sample, lastResultAtMap: { '抖音': Date.now() } });
  ui.event({ type: 'extractDone' });
  await tick();
  assert.equal(ui.elements.csv.disabled, false);
  assert.equal(ui.elements.period.disabled, false);
  assert.match(ui.elements.result.textContent, /单篇作品: 1 条/);
});

test('旧冷却查询晚返回时不能重新启用已启动任务的按钮', async () => {
  const local = storage();
  const ui = popup(local, { sendMessage() {} }); // 提取请求保持未完成
  await tick();
  const oldRead = deferred();
  local.get = () => oldRead.promise;
  vm.runInContext('refreshBtnState()', ui.context);
  ui.elements.extract.events.click();
  oldRead.resolve({ lastResultAtMap: {} });
  await tick();
  assert.equal(ui.elements.extract.disabled, true);
  assert.equal(ui.elements.period.disabled, true);
  assert.match(ui.elements.status.textContent, /提取中/);
});

test('本弹窗发起任务时，完成广播不覆盖响应结果或留下运行状态', async () => {
  const local = storage();
  let callback;
  const ui = popup(local, { sendMessage(id, msg, done) { callback = done; } });
  await tick();
  const extraction = ui.elements.extract.events.click();
  await tick();
  await local.set({ running: false, lastResult: sample, lastResultAtMap: { '抖音': Date.now() } });
  ui.event({ type: 'extractDone' });
  callback({ ok: true, data: sample });
  await extraction;
  assert.equal(ui.elements.csv.disabled, false);
  assert.equal(ui.elements.period.disabled, false);
  assert.match(ui.elements.status.textContent, /完成 ✓/);
});

test('B 站共享后台任务锁、完成状态和平台冷却', async () => {
  const bg = background();
  const start = await bg.send({ ...begin, platform: '哔哩哔哩' });
  assert.equal(start.ok, true);
  const result = await bg.send({ type: 'endExtraction', taskId: start.taskId, data: { ...sample, platform: '哔哩哔哩' } });
  assert.equal(result.ok, true);
  assert.equal(bg.local.state.lastResult.platform, '哔哩哔哩');
  assert.ok((await bg.send({ ...begin, platform: '哔哩哔哩' })).cooldown > 0);
});

test('B 站部分周报提取和恢复后均可下载，去除旧版缺日说明并保留其他警告', async () => {
  const data = { ...sample, platform: '哔哩哔哩', scopeLabel: '周度', period: '2026年50周',
    summaryCsv: '周期,播放量\n2026年50周,21\n', warning: '作品指标异常', dataNote: '作品按发布时间筛选',
    posts: [{ coverUrl: 'https://i0.hdslb.com/a.jpg', coverFileName: '01_BV0000000001.jpg' }] };
  const note = '已统计 6/7 天，缺 2026.12.13';
  const cached = { ...data, warning: '汇总' + note + '；' + data.warning,
    summaryCsv: data.summaryCsv.replace(data.period, data.period + '（' + note + '）') };
  const local = storage({ lastResult: cached });
  const ui = popup(local, {
    query: (_, done) => done([{ id: 2, url: 'https://member.bilibili.com/' }]),
    sendMessage: (_, msg, done) => done({ ok: true, data }),
  });
  await tick();
  function check() {
    assert.equal(ui.elements.csv.disabled, false);
    assert.equal(ui.elements.postCsv.disabled, false);
    assert.equal(ui.elements.zipCover.disabled, false);
    assert.doesNotMatch(ui.elements.result.textContent, /6\/7 天|2026\.12\.13/);
    assert.match(ui.elements.result.textContent, /⚠ 作品指标异常\n作品按发布时间筛选/);
    assert.equal(vm.runInContext('latest.summaryCsv', ui.context), data.summaryCsv);
  }
  check();
  assert.deepEqual(local.state.lastResult, cached);
  await ui.elements.extract.events.click();
  check();
});

test('恢复 B 站部分成功结果时，仅启用有效产物下载', async () => {
  const local = storage({ lastResult: { ...sample, platform: '哔哩哔哩', summaryCsv: '', dataNote: '所选周期发布作品的累计数据' } });
  const ui = popup(local);
  await tick();
  assert.equal(ui.elements.platform.value, '哔哩哔哩');
  assert.equal(ui.elements.csv.disabled, true);
  assert.equal(ui.elements.postCsv.disabled, false);
  assert.equal(ui.elements.zipCover.disabled, true);
  assert.match(ui.elements.result.textContent, /累计数据/);
  assert.equal(vm.runInContext('urlMatches("https://member.bilibili.com/platform/data-up/video/", "哔哩哔哩")', ui.context), true);
  assert.equal(vm.runInContext('urlMatches("https://www.bilibili.com/", "哔哩哔哩")', ui.context), false);
});

test('空作品结果不启用明细和封面下载，有封面时恢复封面按钮', async () => {
  const local = storage({ lastResult: { ...sample, platform: '哔哩哔哩', posts: [], count: 0 } });
  const ui = popup(local);
  await tick();
  assert.equal(ui.elements.csv.disabled, false);
  assert.equal(ui.elements.postCsv.disabled, true);
  assert.equal(ui.elements.zipCover.disabled, true);
  local.state.lastResult.posts = [{ coverUrl: 'https://i0.hdslb.com/a.jpg', coverFileName: '01_BV0000000001.jpg' }];
  ui.event({ type: 'extractDone' });
  await tick();
  assert.equal(ui.elements.zipCover.disabled, false);
});

test('取消的平台及其临时样本请求均被拒绝，不修改任务状态', async () => {
  const bg = background(storage({ lastResult: sample }));
  const page = content((msg) => bg.send(msg));
  for (const period of ['month', 'week', 'sample-video', 'sample-month-202609']) {
    assert.equal((await bg.send({ type: 'beginExtraction', platform: '小红书', period })).ok, false);
    assert.equal((await page.send({ type: 'extract', platform: '小红书', period })).ok, false);
  }
  assert.equal(bg.local.state.running, undefined);
  assert.deepEqual(bg.local.state.lastResult, sample);
  assert.equal(bg.events.length, 0);
});

test('取消的平台遗留任务不能阻塞新任务，晚到回包不能覆盖结果', async () => {
  const bg = background(storage({ running: true, runningPlatform: '小红书', runningPeriod: 'sample-video', runningAt: Date.now(), runningId: 'removed-task', runningTabId: 1, lastResult: sample }));
  const oldReply = { type: 'endExtraction', taskId: 'removed-task', data: { platform: '小红书', count: 99 } };
  assert.equal((await bg.send(oldReply)).ok, false);
  const started = await bg.send(begin, 2);
  assert.equal(started.ok, true);
  assert.equal((await bg.send(oldReply)).ok, false);
  assert.equal(bg.local.state.runningId, started.taskId);
  assert.deepEqual(bg.local.state.lastResult, sample);
  assert.equal((await bg.send({ type: 'endExtraction', taskId: started.taskId, data: sample }, 2)).ok, true);
});

test('升级后忽略取消平台的旧任务、结果及错误，仍可选择并提取其他平台', async () => {
  const ui = popup(storage({ running: true, runningAt: Date.now(), runningPlatform: '小红书', lastResult: { ...sample, platform: '小红书' }, lastError: { platform: '小红书', period: 'week', message: '旧错误', at: Date.now() } }));
  await tick();
  assert.equal(ui.elements.platform.value, '抖音');
  assert.equal(ui.elements.platform.disabled, false);
  assert.equal(ui.elements.extract.disabled, false);
  assert.equal(ui.elements.result.textContent, '');
  assert.equal(ui.elements.status.textContent, '');
  for (const key of ['csv', 'postCsv', 'zipCover']) assert.equal(ui.elements[key].disabled, true);
  assert.equal(vm.runInContext('urlMatches("https://creator.xiaohongshu.com/", "小红书")', ui.context), false);
});

test('取消平台的旧错误不影响恢复其他平台的成功结果', async () => {
  const ui = popup(storage({ lastResult: { ...sample, platform: '哔哩哔哩' }, lastError: { platform: '小红书', period: 'week', message: '旧错误', at: Date.now() } }));
  await tick();
  assert.equal(ui.elements.platform.value, '哔哩哔哩');
  assert.equal(ui.elements.csv.disabled, false);
  assert.equal(ui.elements.postCsv.disabled, false);
  assert.match(ui.elements.result.textContent, /哔哩哔哩/);
  assert.doesNotMatch(ui.elements.status.textContent, /旧错误/);
});


// 固定时钟与合成响应：不访问真实平台或控制浏览器。
class ReviewDate extends Date {
  constructor(...args) { super(...(args.length ? args : ['2026-10-28T12:00:00+08:00'])); }
  static now() { return new ReviewDate().getTime(); }
}
const channelNames = ['推荐', '分享', '主页', '朋友♡', '订阅号消息', '关注', '其他'];
const channelTotals = () => Object.fromEntries(['browse', 'like', 'fav', 'comment', 'forward'].map((key) => [key, [0, '0']]));
async function channelResult({ totalData = channelTotals(), tabs = channelNames.map((tabTypeName) => ({ tabTypeName, data: { browse: [0] } })), fans = { total: [10, 8], netAdd: [0, -2] }, posts = [] } = {}) {
  const { context } = content(undefined, { Date: ReviewDate });
  context.reply = { totalData, dataByTabtype: tabs };
  context.fans = fans;
  context.items = posts;
  vm.runInContext(`readFinderId = async () => 'test@finder';
    axhr = async url => ({errCode: 0, data: url.includes('new_post_total_data') ? reply
      : url.includes('fans_trend') ? fans : {list: items, totalCount: items.length}})`, context);
  return vm.runInContext('channelsExtract("month")', context);
}
const summaryRow = (result) => result.summaryCsv.trimEnd().split('\n')[1].split(',');

test('视频号空汇总、渠道和粉丝数组留空并提示，不制造零值', async () => {
  const empty = { totalData: {}, tabs: [], fans: { total: [], netAdd: [] } };
  await assert.rejects(channelResult(empty), /没有可导出的有效数据/);
  const result = await channelResult({ ...empty, posts: [channelPost(1)] });
  assert.equal(result.summaryCsv, '');
  assert.equal(result.count, 1);
  assert.match(result.warning, /汇总.*留空/);
  assert.match(result.warning, /来源.*留空/);
  assert.match(result.warning, /关注者.*留空/);
});

test('视频号真实零值及负数净增保持有效', async () => {
  const result = await channelResult();
  assert.deepEqual(summaryRow(result).slice(1), [...Array(12).fill('0'), '-2', '8']);
  assert.equal(result.warning, '');
});

test('视频号缺失总量不能用存在重叠的渠道分解代替', async () => {
  const result = await channelResult({ totalData: null, tabs: [
    { tabTypeName: '推荐', data: { browse: [9], like: [3] } },
    { tabTypeName: '分享', data: { browse: [7], like: [3] } },
  ] });
  const row = summaryRow(result);
  assert.equal(row[1], '');
  assert.equal(row[9], '');
  assert.equal(row[2], '9');
  assert.equal(row[3], '7');
  assert.match(result.warning, /汇总.*留空/);
});

test('视频号异常数组不截断、不部分相加、不转换成零', async () => {
  for (const bad of [undefined, null, [], 12, {}, [null], [''], ['  '], [false], ['12px'], [1.5], [-1], [Infinity], [NaN], [1, null], [Number.MAX_SAFE_INTEGER, 1]]) {
    const result = await channelResult({ totalData: { ...channelTotals(), browse: bad } });
    assert.equal(summaryRow(result)[1], '', JSON.stringify(bad));
    assert.equal(summaryRow(result)[10], '0');
    assert.match(result.warning, /播放量.*留空/);
  }
});

test('视频号来源同名累加，未知来源并入其他；含无效数据的来源独立留空', async () => {
  const result = await channelResult({ tabs: [
    { tabTypeName: '推荐', data: { browse: [2, 3] } },
    { tabTypeName: '推荐', data: { browse: ['4'] } },
    { tabTypeName: '分享', data: { browse: [5] } },
    { tabTypeName: '分享', data: { browse: [null] } },
    { tabTypeName: '新渠道', data: { browse: [7] } },
    { tabTypeName: '其他', data: { browse: [1] } },
  ] });
  const row = summaryRow(result);
  assert.equal(row[1], '0');
  assert.equal(row[2], '9');
  assert.equal(row[3], '');
  assert.equal(row[8], '8');
  assert.match(result.warning, /来源.*分享.*留空/);
});

test('视频号粉丝两列分别校验，保留仍然有效的一列', async () => {
  for (const [fans, expected] of [
    [{ total: [], netAdd: [-1, 2] }, ['1', '']],
    [{ total: [9], netAdd: [] }, ['', '9']],
    [{ total: [null], netAdd: [0] }, ['0', '']],
  ]) {
    const result = await channelResult({ fans });
    assert.deepEqual(summaryRow(result).slice(13), expected);
    assert.match(result.warning, /关注者.*留空/);
  }
});

test('视频号作品缺少时长与平均播放时长时留空，真实零值正常输出', async () => {
  const result = await channelResult({ posts: [
    { createTime: 1789444800 },
    { createTime: 1789444801, desc: { media: [{ videoPlayLen: 0 }] }, avgPlayTimeSec: 0 },
    { createTime: 1789444802, desc: { media: [{ videoPlayLen: 'bad' }] }, avgPlayTimeSec: 'bad' },
  ] });
  assert.equal(result.posts[0].durationSec, '');
  assert.equal(result.posts[0].avgPlay, '');
  assert.equal(result.posts[1].durationSec, 0);
  assert.equal(result.posts[1].avgPlay, '0.00');
  assert.equal(result.posts[2].durationSec, '');
  assert.equal(result.posts[2].avgPlay, '');
  assert.match(result.warning, /时长.*留空/);
});

test('共享请求超时覆盖 JSON 响应体读取，超时后重试并清理计时器', async () => {
  const timers = new Map();
  let sequence = 0, attempts = 0, aborted = false;
  const { context } = content(undefined, {
    setTimeout(fn, ms) {
      if (ms !== 20000) return setTimeout(fn, 0);
      const id = ++sequence; timers.set(id, fn); return id;
    },
    clearTimeout(id) { if (!timers.delete(id)) clearTimeout(id); },
    async fetch(url, { signal }) {
      attempts++;
      return { ok: true, json: attempts === 1
        ? () => new Promise((resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted body')); }, { once: true }))
        : async () => ({ value: 7 }) };
    },
  });
  const request = vm.runInContext('axhr("https://example.test")', context);
  await tick();
  assert.equal(timers.size, 1, '收到响应头后仍须保留响应体的超时保护');
  [...timers.values()][0]();
  assert.equal((await request).value, 7);
  assert.equal(aborted, true);
  assert.equal(attempts, 2);
  assert.equal(timers.size, 0);
});

test('共享请求的 JSON 解析失败最多尝试三次，失败后清理计时器', async () => {
  let attempts = 0;
  const timers = new Set();
  const { context } = content(undefined, {
    setTimeout(fn, ms) { const id = setTimeout(fn, ms === 900 ? 0 : ms); if (ms === 20000) timers.add(id); return id; },
    clearTimeout(id) { timers.delete(id); clearTimeout(id); },
    async fetch() { attempts++; return { ok: true, async json() { throw new Error('bad json'); } }; },
  });
  await assert.rejects(vm.runInContext('axhr("https://example.test")', context), /请求失败/);
  assert.equal(attempts, 3);
  assert.equal(timers.size, 0);
});

test('共享请求 HTTP 错误不重试、不读取响应体且清理计时器', async () => {
  let attempts = 0, reads = 0, cleared = 0;
  const { context } = content(undefined, {
    setTimeout: () => 1, clearTimeout: () => { cleared++; },
    async fetch() { attempts++; return { ok: false, status: 403, async json() { reads++; } }; },
  });
  await assert.rejects(vm.runInContext('axhr("https://example.test")', context), /HTTP 403/);
  assert.equal(attempts, 1);
  assert.equal(reads, 0);
  assert.equal(cleared, 1);
});

const douyinItem = (id, count = 7) => ({ id, description: '作品' + id, create_time: new Date('2026-09-15T12:00:00+08:00').getTime() / 1000, metrics: { view_count: count } });
async function douyinPages(pages) {
  const calls = [];
  const { context } = content(undefined, { Date: ReviewDate, setTimeout: fn => { fn(); } });
  context.axhr = async (url) => {
    calls.push(url);
    if (url.includes('work_list')) {
      const index = Number(new URL(url).searchParams.get('max_cursor'));
      return { status_code: 0, ...pages[index], has_more: index < pages.length - 1, max_cursor: index + 1 };
    }
    return { status_code: 0, metrics: [{ english_metric_name: 'play_cnt', metric_value: 1 }] };
  };
  return { result: await vm.runInContext('douyinExtract("month", 4)', context), calls };
}

test('抖音跨页重复作品只导出及补充查询一次，保留首次取得的指标', async () => {
  const { result, calls } = await douyinPages([
    { items: [douyinItem('1')] },
    { items: [douyinItem('1', 999), douyinItem('2')] },
  ]);
  assert.equal(result.count, 2);
  assert.deepEqual(Array.from(result.posts, (p) => p.plays), [7, 7]);
  assert.equal(result.postCsv.trimEnd().split('\n').length, 3);
  assert.equal(calls.filter((url) => url.includes('/item/play/source')).length, 2);
  assert.equal(calls.filter((url) => url.includes('/item_analysis/search/keyword')).length, 2);
  assert.match(result.warning, /去重 1 条重复作品/);
});

test('抖音同页数字和字符串 ID 视为同一作品，时长按 ID 关联', async () => {
  const { result } = await douyinPages([{ items: [douyinItem(1), douyinItem('1'), douyinItem('2')], aweme_list: [{ item_id: '2', duration: 22000 }, { item_id: '1', duration: 11000 }] }]);
  assert.equal(result.count, 2);
  assert.deepEqual(Array.from(result.posts, (p) => p.duration), [11, 22]);
  assert.match(result.warning, /去重 1 条重复作品/);
});

test('抖音后续页补齐先前只有时长的作品，按 ID 合并为一条', async () => {
  const { result } = await douyinPages([
    { items: [douyinItem('1')], aweme_list: [{ item_id: '2', duration: 22000 }] },
    { items: [douyinItem('2')], aweme_list: [{ item_id: '1', duration: 11000 }] },
  ]);
  assert.equal(result.count, 2);
  assert.deepEqual(Array.from(result.posts, (p) => p.duration), [11, 22]);
  assert.equal(result.warning, '');
});

test('封面下载期间收到另一平台周期结果，ZIP 名称和内容仍属启动时的批次', async () => {
  const old = { ...sample, platform: '哔哩哔哩', coverFolder: '2026年09月_月度作品封面', posts: [{ coverUrl: 'https://i0.hdslb.com/A.png', coverFileName: 'A.png' }] };
  const local = storage({ lastResult: old });
  const ui = popup(local);
  await tick();
  const pending = deferred(), saved = [], fetched = [];
  ui.context.fetch = async (url) => { fetched.push(url); await pending.promise; return mockCover(png); };
  ui.context.saveBlob = async (name, blob) => { saved.push({ name, blob }); return true; };
  const download = ui.elements.zipCover.events.click();
  await tick();
  await local.set({ lastResult: { ...sample, period: '2026年43周', scopeLabel: '周度', coverFolder: '2026年43周_周度作品封面', posts: [{ coverUrl: 'https://example.test/B.jpg', coverFileName: 'B.jpg' }] } });
  ui.event({ type: 'extractDone' });
  await tick();
  assert.equal(ui.elements.platform.value, '抖音');
  pending.resolve();
  await download;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, '哔哩哔哩_2026年09月_月度作品封面.zip');
  assert.deepEqual(fetched, [old.posts[0].coverUrl]);
  const zip = Buffer.from(await saved[0].blob.arrayBuffer());
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  const nameLength = zip.readUInt16LE(26), extraLength = zip.readUInt16LE(28);
  assert.equal(zip.subarray(30, 30 + nameLength).toString(), 'A.png');
  const offset = 30 + nameLength + extraLength;
  assert.deepEqual(zip.subarray(offset, offset + zip.readUInt32LE(18)), png);
});


test('抖音缺少 ID 的作品明确跳过，不发出无法关联的补充请求', async () => {
  const { result, calls } = await douyinPages([{ items: [douyinItem(undefined), douyinItem(''), null, douyinItem('1')] }]);
  assert.equal(result.count, 1);
  assert.equal(result.posts[0].title, '作品1');
  assert.match(result.warning, /3 条作品缺少有效 ID，已跳过/);
  const details = calls.filter((url) => url.includes('/item/') || url.includes('/item_analysis/'));
  assert.equal(details.length, 2);
  for (const url of details) {
    const params = new URL(url).searchParams;
    assert.equal(params.get('item_id') || params.get('id'), '1');
  }
});

const channelPost = (id, extra = {}) => ({
  objectId: String(id), createTime: 1789444800, readCount: id, fullPlayRate: 0,
  avgPlayTimeSec: 3, desc: { media: [{ videoPlayLen: 10 }] }, ...extra,
});
async function channelPages(pages) {
  let calls = 0;
  const { context } = content(undefined, { Date: ReviewDate, setTimeout: fn => setTimeout(fn, 0) });
  context.readFinderId = async () => 'test@finder';
  context.axhr = async url => {
    if (url.includes('post_list')) {
      const data = pages[calls++];
      return data?.errCode ? data : { errCode: 0, data };
    }
    if (url.includes('fans_trend')) return { errCode: 0, data: { total: [1], netAdd: [0] } };
    return { errCode: 0, data: { totalData: channelTotals(), dataByTabtype: channelNames.map(tabTypeName => ({ tabTypeName, data: { browse: [0] } })) } };
  };
  return { result: await context.channelsExtract('month'), calls };
}

test('视频号按作品标识去重，跨过单页重复，不能按时间戳合并', async () => {
  const { result, calls } = await channelPages([[1, 2], [2], [3]].map(ids => ({ list: ids.map(id => channelPost(id)), totalCount: 3 })));
  assert.deepEqual(Array.from(result.posts, p => p.plays), [1, 2, 3]);
  assert.equal(calls, 3);
  assert.match(result.warning, /去重/);
});

test('视频号提前空页、异常列表、总数异常及未取得新作品均提示不完整', async () => {
  const first = { list: [channelPost(1)], totalCount: 3 };
  for (const tail of [[{ list: [], totalCount: 3 }], [{ list: {} }], [{ list: [], totalCount: -1 }], [first, first]]) {
    const { result, calls } = await channelPages([first, ...tail]);
    assert.equal(result.count, 1);
    assert.match(result.warning, /不完整/);
    assert.ok(calls <= 3);
  }
  const { result } = await channelPages([{ list: [], totalCount: 0 }]);
  assert.equal(result.warning, '');
  assert.equal(result.count, 0);
});

test('视频号第二页登录失效仍可下载第一页作品和汇总', async () => {
  const { result } = await channelPages([{ list: [channelPost(1)], totalCount: 2 }, { errCode: 300334 }]);
  assert.equal(result.count, 1);
  assert.ok(result.summaryCsv && result.postCsv);
  assert.match(result.warning, /登录已失效/);
});

test('抖音跳过游标前进的空页，警告异常响应及循环游标', async () => {
  const { result } = await douyinPages([{ items: [douyinItem(1)] }, { items: [], aweme_list: [] }, { items: [douyinItem(2)] }]);
  assert.equal(result.count, 2);
  const bad = await douyinPages([{ items: [douyinItem(1)] }, { items: {} }]);
  assert.equal(bad.result.count, 1);
  assert.match(bad.result.warning, /不完整/);
  const { result: stopped, calls } = await dyScenario({
    page: n => ({ status_code: 0, items: [], has_more: true, max_cursor: n % 2 }),
  });
  assert.match(stopped.warning, /游标/);
  assert.equal(calls.filter(u => u.includes('work_list')).length, 2);
});

test('抖音第 200 页是硬上限，仅有后续页时提示截断', async () => {
  for (const size of [200, 201]) {
    const { result, calls } = await douyinPages(Array.from({ length: size }, (_, i) => ({ items: [douyinItem(i + 1)] })));
    assert.equal(calls.filter(u => u.includes('work_list')).length, 200);
    assert.equal(result.count, 200);
    assert.equal(result.warning.includes('200 页'), size === 201);
  }
});

const metric = (english_metric_name, metric_value) => ({ english_metric_name, metric_value });
async function dyScenario({
  dash = [metric('play_cnt', 0)], fans = { status_code: 0, metrics: [metric('net_fans_cnt', -1)] },
  page = () => ({ status_code: 0, items: [douyinItem(1)], has_more: false }),
  detail = () => ({ status_code: 0 }), calls = [],
} = {}) {
  const { context } = content(undefined, { Date: ReviewDate, setTimeout: fn => { fn(); } });
  let index = 0;
  context.axhr = async url => {
    calls.push(url);
    if (url.includes('dashboard/fans')) {
      if (fans instanceof Error) throw fans;
      return fans;
    }
    if (url.includes('dashboard')) return { status_code: 0, metrics: dash };
    if (url.includes('work_list')) return page(++index);
    return detail(url);
  };
  return { result: await context.douyinExtract('month', 4), calls };
}
const extraCalls = calls => calls.filter(u => u.includes('/item/') || u.includes('/item_analysis/'));

test('抖音翻页中断保留前页作品，登录失效后停止补查', async () => {
  const { result, calls } = await dyScenario({ page: n => n === 1
    ? { status_code: 0, items: [douyinItem(1)], has_more: 1, max_cursor: 1 } : { status_code: 8 } });
  assert.equal(result.count, 1);
  assert.match(result.postCsv, /作品1/);
  assert.match(result.warning, /登录已失效/);
  assert.equal(extraCalls(calls).length, 0);
});

test('抖音 20 篇作品登录失效只允许已在途请求，非登录错误继续', async () => {
  for (const status_code of [8, 1001]) {
    const { result, calls } = await dyScenario({
      page: () => ({ status_code: 0, items: Array.from({ length: 20 }, (_, i) => douyinItem(i + 1)), has_more: 0 }),
      detail: () => ({ status_code }),
    });
    assert.equal(result.count, 20);
    const requests = extraCalls(calls);
    if (status_code === 8) {
      assert.ok(requests.length > 0 && requests.length <= 4);
      assert.ok(requests.every(u => !u.includes('/keyword')));
      assert.match(result.warning, /跳过/);
    } else assert.equal(requests.length, 40);
  }
});

test('粉丝接口空值、业务失败、超时不丢总览及作品，失效时停止新请求', async () => {
  for (const fans of [{ status_code: 0, metrics: [] }, { status_code: 1001 }, new Error('timeout'), { status_code: 8 }]) {
    const { result, calls } = await dyScenario({ fans });
    assert.equal(summaryRow(result)[3], '0');
    assert.equal(summaryRow(result)[11], '');
    assert.match(result.warning, /粉丝/);
    assert.equal(result.count, fans.status_code === 8 ? 0 : 1);
    if (fans.status_code === 8) {
      assert.equal(calls.length, 2);
      assert.match(result.warning, /登录已失效/);
    }
  }
});

test('无汇总指标且没有作品时抖音不保存空 CSV，仍支持仅有有效作品', async () => {
  const options = { dash: [], fans: { status_code: 0, metrics: [] } };
  await assert.rejects(dyScenario({ ...options, page: () => ({ status_code: 0 }) }), /汇总|数据/);
  const { result } = await dyScenario(options);
  assert.equal(result.summaryCsv, '');
  assert.equal(result.count, 1);
});

test('异常指标留空并提示，保留合法零值及负净增', async () => {
  for (const raw of [null, '  ', false, 'bad', -1, Infinity]) {
    const { result } = await dyScenario({
      dash: [metric('avg_view_second', raw), metric('completion_rate_5s', raw), metric('play_cnt', 0)],
      page: () => ({ status_code: 0, items: [{ ...douyinItem(1), metrics: {
        avg_view_second: raw, completion_rate: raw, bounce_rate_2s: 0, view_count: raw,
      } }], has_more: false }),
    });
    assert.deepEqual(summaryRow(result).slice(7, 12), ['', '', '', '', '-1']);
    assert.equal(result.posts[0].finish, '');
    assert.equal(result.posts[0].plays, '');
    assert.equal(result.posts[0].avgPlay, '');
    assert.equal(result.posts[0].bounce2s, '0.00%');
    assert.match(result.warning, /留空/);
    assert.doesNotMatch(result.summaryCsv + result.postCsv, /NaN|Infinity/);
  }
  const wx = await channelResult({ posts: [channelPost(1, { fullPlayRate: 1.7 }), channelPost(2, { fullPlayRate: 'bad' }), channelPost(3)] });
  assert.deepEqual(Array.from(wx.posts, p => p.fullRate), ['', '', '0.00%']);
  assert.match(wx.warning, /完播率/);
});

test('后台拒绝不可下载的空结果，保留旧缓存，失败仅冷却 5 秒', async () => {
  const local = storage({ lastResult: sample }), bg = background(local);
  const { taskId } = await bg.send(begin);
  const reply = await bg.send({ type: 'endExtraction', taskId, data: { ...sample, summaryCsv: '', posts: [], count: 0, postCsv: '标题\n' } });
  assert.equal(reply.ok, false);
  assert.deepEqual(local.state.lastResult, sample);
  assert.equal(bg.events.at(-1).message.type, 'extractFailed');
  assert.equal(local.state.lastResultAtMap, undefined);
  assert.ok((await bg.send(begin)).cooldown <= 5);
});

test('配额不足时仅原弹窗可下载，广播和通知必须说明未保存', async () => {
  const local = storage({ lastResult: sample });
  const original = local.set;
  local.set = async v => { if (v.lastResult) throw new Error('quota'); await original(v); };
  const bg = background(local);
  const first = popup(local, { sendMessage: async (id, msg, done) => {
    const { taskId } = await bg.send(begin);
    done(await bg.send({ type: 'endExtraction', taskId, data: { ...sample, count: 2, posts: [{}, {}] } }));
  } });
  await tick();
  await first.elements.extract.events.click();
  assert.equal(first.elements.csv.disabled, false);
  assert.match(first.elements.status.textContent, /未保存/);
  assert.match(bg.notifications[0].message, /未保存/);
  assert.doesNotMatch(bg.notifications[0].message, /可打开扩展下载/);
  assert.notEqual(bg.events[0].message.type, 'extractDone');
  assert.equal(local.state.lastResult.count, 1);
  const reopened = popup(local);
  await tick();
  assert.equal(reopened.elements.csv.disabled, true);
  assert.match(reopened.elements.status.textContent, /存储失败/);
  assert.doesNotMatch(reopened.elements.status.textContent, /尽快下载/);
});

test('同平台同周期失败后重开及切换回原周期都不启用旧结果', async () => {
  const local = storage({ lastResult: sample, lastError: { platform: '抖音', period: 'month', message: '重试失败', at: Date.now() } });
  const ui = popup(local);
  await tick();
  for (const period of ['week', 'month']) {
    ui.elements.period.value = period;
    ui.elements.period.events.change();
    await tick();
    assert.equal(ui.elements.csv.disabled, true);
    assert.equal(ui.elements.postCsv.disabled, true);
    assert.equal(ui.elements.result.textContent, '');
    assert.equal(ui.elements.status.textContent.includes('重试失败'), period === 'month');
  }
});

test('跨平台成功不能清除前一个平台的 5 秒失败冷却，弹窗与后台一致', async () => {
  const bg = background();
  const a = await bg.send(begin);
  await bg.send({ type: 'endExtraction', taskId: a.taskId, error: '失败' });
  const b = await bg.send({ ...begin, platform: '视频号' }, 2);
  await bg.send({ type: 'endExtraction', taskId: b.taskId, data: { ...sample, platform: '视频号' } }, 2);
  const ui = popup(bg.local);
  await tick();
  ui.elements.platform.value = '抖音';
  ui.elements.platform.events.change();
  await tick();
  assert.equal(ui.elements.extract.disabled, true);
  assert.ok((await bg.send(begin)).cooldown > 0);
  bg.local.state.lastFailureAtMap['抖音'] -= 6000;
  assert.equal((await bg.send(begin)).ok, true);
});

test('活动任务续期必须匹配原标签与任务，后台重启后仍保护长任务', async () => {
  const bg = background();
  const { taskId } = await bg.send(begin);
  const old = Date.now() - 31 * 60000;
  bg.local.state.runningAt = old;
  const worker = background(bg.local);
  const pulse = { type: 'extractionHeartbeat', taskId };
  assert.equal((await worker.send(pulse, 3)).ok, false);
  assert.equal((await worker.send({ ...pulse, taskId: 'late' })).ok, false);
  assert.equal(worker.local.state.runningAt, old);
  assert.equal((await worker.send(pulse)).ok, true);
  assert.equal((await worker.send(begin, 2)).busy, true);
  assert.equal((await worker.send({ type: 'endExtraction', taskId, data: sample })).ok, true);
});

test('内容脚本在任务运行时发心跳，结束后清理计时器', async () => {
  const pending = deferred(), timers = new Map(), messages = [];
  const page = content(async msg => { messages.push(msg); return { ok: true, taskId: 'original' }; }, {
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  page.context.douyinExtract = () => pending.promise;
  const request = page.send({ type: 'extract', platform: '抖音' });
  await tick();
  assert.equal(timers.size, 1);
  const [timer, ms] = [...timers][0];
  assert.ok(ms > 0 && ms < 30 * 60000);
  timers.delete(timer);
  await timer();
  assert.equal(messages[1].type, 'extractionHeartbeat');
  assert.equal(messages[1].taskId, 'original');
  assert.equal((await page.send({ type: 'checkExtraction', taskId: 'original' })).active, true);
  pending.resolve(sample);
  await request;
  assert.equal(timers.size, 0);
  assert.equal((await page.send({ type: 'checkExtraction', taskId: 'original' })).active, false);
});

test('标签页被关闭或刷新时只释放对应的中断任务，旧回包不覆盖缓存', async () => {
  for (const reason of ['removed', 'updated']) {
    const bg = background(storage({ lastResult: sample }));
    const { taskId } = await bg.send(begin);
    bg.tabs.removed(3);
    bg.tabs.updated(1, { status: 'loading' });
    bg.tabs.active = true;
    bg.tabs.updated(1, { status: 'complete' });
    await tick();
    assert.equal(bg.local.state.running, true);
    bg.tabs.active = false;
    if (reason === 'removed') bg.tabs.removed(1);
    else bg.tabs.updated(1, { status: 'complete' });
    await tick();
    assert.equal(bg.local.state.running, false);
    assert.equal(bg.events.at(-1).message.type, 'extractFailed');
    assert.deepEqual(bg.local.state.lastResult, sample);
    assert.equal((await bg.send({ type: 'endExtraction', taskId, data: sample })).ok, false);
    assert.equal((await bg.send({ ...begin, platform: '视频号' }, 2)).ok, true);
  }
});

test('已打开的弹窗在任务失联超时后自动恢复，不必关闭再打开', async () => {
  const local = storage({ running: true, runningAt: Date.now(), runningPlatform: '抖音' });
  const ui = popup(local);
  await tick();
  assert.equal(ui.elements.extract.disabled, true);
  local.state.runningAt -= 31 * 60000;
  for (const fn of [...ui.intervals.values()]) fn();
  await tick();
  assert.equal(ui.elements.extract.disabled, false);
  assert.equal(ui.elements.platform.disabled, false);
  assert.equal(ui.intervals.size, 0);
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
function mockCover(data, type = '') {
  return { ok: true, headers: { get: () => type }, arrayBuffer: async () => Uint8Array.from(data).buffer };
}
async function coverPopup(urls) {
  const posts = urls.map(name => ({ coverUrl: 'https://i0.hdslb.com/' + name, coverFileName: name + '.png' }));
  const ui = popup(storage({ lastResult: { ...sample, coverFolder: '封面', posts } }));
  await tick();
  ui.saved = [];
  ui.context.saveBlob = async (name, blob) => { ui.saved.push(Buffer.from(await blob.arrayBuffer())); return true; };
  return ui;
}

test('封面下载超时覆盖请求与响应体，ZIP 只保留有效图片并清理计时器', async () => {
  const ui = await coverPopup(['ok', 'headers', 'body', 'expired', 'empty', 'error', 'invalid']);
  const timers = new Set();
  ui.context.setTimeout = fn => { timers.add(fn); return fn; };
  ui.context.clearTimeout = fn => timers.delete(fn);
  const hang = signal => new Promise((resolve, reject) => {
    if (!signal) return reject(new Error('missing abort'));
    signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
  });
  ui.context.fetch = async (url, options) => {
    const name = url.split('/').at(-1);
    if (name === 'headers') return hang(options?.signal);
    if (name === 'body') return { ok: true, arrayBuffer: () => hang(options?.signal) };
    if (name === 'expired') return mockCover(Buffer.from('<html>expired</html>'), 'image/jpeg');
    if (name === 'empty') return mockCover([]);
    if (name === 'error') return { ok: false, status: 404 };
    if (name === 'invalid') return mockCover([7, 8]);
    return mockCover(png, 'application/octet-stream');
  };
  const download = ui.elements.zipCover.events.click();
  await tick();
  assert.equal(timers.size, 2);
  for (const timeout of [...timers]) timeout();
  await download;
  assert.equal(timers.size, 0);
  assert.equal(ui.saved.length, 1);
  assert.match(ui.elements.status.textContent, /已打包 1 张封面.*6 张失败/);
  assert.ok(ui.saved[0].includes(Buffer.from('ok.png')));
  assert.ok(!ui.saved[0].includes(Buffer.from('expired')));
  assert.equal(ui.saved[0].readUInt16LE(ui.saved[0].length - 12), 1);
});

test('全部封面为 200 错误页或空响应时不生成 ZIP', async () => {
  const ui = await coverPopup(['html', 'empty']);
  ui.context.fetch = async u => mockCover(u.endsWith('html') ? Buffer.from('<html>error</html>') : []);
  await ui.elements.zipCover.events.click();
  assert.equal(ui.saved.length, 0);
  assert.match(ui.elements.status.textContent, /没有可打包封面/);
});

test('本地自然周跨夏令时、年界及北京时间的起止日期和周编号', () => {
  const { execFileSync } = require('node:child_process');
  for (const [tz, now, start, end, label] of [
    ['America/New_York', '2026-03-12', '20260302', '20260308', '2026年10周'],
    ['America/New_York', '2026-11-04', '20261026', '20261101', '2026年44周'],
    ['Europe/Berlin', '2026-03-31', '20260323', '20260329', '2026年13周'],
    ['Asia/Shanghai', '2026-03-12', '20260302', '20260308', '2026年10周'],
    ['Asia/Shanghai', '2026-01-07', '20251229', '20260104', '2026年1周'],
  ]) {
    const code = [
      "const vm=require('node:vm'), fs=require('node:fs');",
      "class Local extends Date { constructor(...args) { super(...(args.length ? args : [process.argv[1] + 'T12:00:00'])); } }",
      "const ctx = { Date:Local, chrome:{runtime:{onMessage:{addListener(){}}}} };",
      "vm.runInNewContext(fs.readFileSync('content.js','utf8'),ctx);",
      "const r=ctx.weekInfo();",
      "console.log(JSON.stringify([r.startD, r.endD, r.label, ctx.cDate(r.startTs).slice(-5), ctx.cDate(r.endTs).slice(-5)]));",
    ].join('\n');
    const result = execFileSync(process.execPath, ['-e', code, now], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, TZ: tz }, encoding: 'utf8', windowsHide: true,
    });
    assert.deepEqual(JSON.parse(result), [start, end, label, '00:00', '00:00'], tz);
  }
});

test('隐私说明区分平台请求、本地缓存和用户另存的文件，并与权限一致', () => {
  const policy = source('docs/index.html').replace(/<[^>]*>/g, '');
  assert.match(policy, /平台.*接口/);
  assert.match(policy, /封面.*请求|请求.*封面/);
  assert.match(policy, /卸载.*本地存储/);
  assert.match(policy, /不会.*删除.*(CSV|ZIP)/);
  assert.doesNotMatch(policy, /不传输.*任何数据|不存在数据传输泄露风险|不留任何数据|从不离开浏览器/);
  const manifest = JSON.parse(source('manifest.json'));
  assert.ok(!manifest.permissions.includes('unlimitedStorage'));
  for (const url of manifest.host_permissions) assert.ok(policy.includes(url.split('/')[2]));
});

test('抖音确认登录失效后不再重试其他在途补充请求', async () => {
  const requests = [], pending = [];
  const { context } = content(undefined, {
    Date: ReviewDate,
    setTimeout(fn, ms) { if (ms === 900) pending.push(fn); return fn; },
    clearTimeout() {},
    async fetch(url) {
      const ok = payload => ({ ok: true, json: async () => payload });
      if (url.includes('dashboard')) return ok({ status_code: 0, metrics: [metric('play_cnt', 1)] });
      if (url.includes('work_list')) return Response.json({ status_code: 0, items: [douyinItem(1), douyinItem(2)], has_more: false });
      requests.push(url);
      if (url.includes('item_id=1')) throw new Error('network');
      return ok({ status_code: 8 });
    },
  });
  const work = context.douyinExtract('month', 2);
  await tick();
  for (let i = 0; i < 3 && pending.length; i++) {
    pending.shift()();
    await tick();
  }
  const result = await work;
  assert.equal(requests.length, 2);
  assert.equal(result.count, 2);
  assert.match(result.warning, /登录失效/);
});

test('抖音正常完整响应的 CSV 列序、比例、时长与来源保持一致', async () => {
  const { result } = await dyScenario({
    dash: ['publish_cnt','homepage_view_cnt','play_cnt','digg_cnt','comment_cnt','share_count','completion_rate_5s','bounce_rate_2s','cover_click_ratio','avg_view_second']
      .map((key, i) => metric(key, [1,2,3,4,5,6,0.7,0.08,0.09,10.23][i])),
    fans: { status_code: 0, metrics: ['net_fans_cnt','new_fans_cnt','cancel_fans_cnt','home_view_fans_cnt','total_fans_cnt']
      .map((key, i) => metric(key, [-1,2,3,4,5][i])) },
    page: () => ({ status_code: 0, items: [{ ...douyinItem(1), metrics: {
      view_count: 5, like_count: 6, comment_count: 7, share_count: 8, favorite_count: 9, danmaku_count: 10,
      completion_rate: 0.11, completion_rate_5s: 0.12, bounce_rate_2s: 0.13, avg_view_second: 14.25,
      subscribe_count: 15, unsubscribe_count: 16, fan_view_proportion: 0.17,
    } }], aweme_list: [{ item_id: '1', duration: 4500 }], has_more: 0 }),
    detail: url => url.includes('play/source')
      ? { status_code: 0, play_source: [{ key: 'search', value: 2 }, { key: 'homepage_hot', value: 3 }] }
      : { status_code: 0, inspire_search: ['测试'] },
  });
  assert.equal(result.warning, '');
  assert.deepEqual(summaryRow(result), ['2026年09月','1','2','3','4','5','6','70.00%','8.00%','9.00%','10.23','-1','2','3','4','5']);
  assert.deepEqual(result.postCsv.trimEnd().split('\n')[1].split(',').slice(3),
    ['4','5','6','7','8','9','10','11.00%','12.00%','13.00%','14.25','15','16','17.00%','推荐页','测试']);
});

test('视频号缺少作品标识时保留同秒作品并明确提示，不能当作已确认取全', async () => {
  const { result } = await channelPages([{ list: [channelPost(1, { objectId: null }), channelPost(2, { objectId: null })], totalCount: 2 }]);
  assert.deepEqual(Array.from(result.posts, p => p.plays), [1, 2]);
  assert.match(result.warning, /缺少可靠标识.*不完整/);
});

// 用原始 JSON 模拟抖音的 19 位数字 ID。先转成 JS Number 会在测试入口就丢失末位。
const longIdA = '7461234567890123456';
const longIdB = '7461234567890123457';
function rawDouyinRow(idLiteral, time, plays, title = '作品') {
  return '{"id":' + idLiteral + ',"create_time":' + time + ',"metrics":{"view_count":' + plays +
    '},"description":' + JSON.stringify(title) + ',"cover":{"url_list":["https://cover.douyinpic.com/example.jpg"]}}';
}
async function extractRawPages(pages, period = 'month') {
  const bg = background(), urls = [];
  let page = 0;
  class December extends Date {
    constructor(...args) { super(...(args.length ? args : ['2026-12-14T10:00:00+08:00'])); }
  }
  const app = content(msg => bg.send(msg), {
    Date: December,
    setTimeout(fn, ms) { return setTimeout(fn, ms === 600 || ms === 900 ? 0 : ms); },
    async fetch(url) {
      urls.push(url);
      if (url.includes('work_list')) return new Response(pages[page++]);
      if (url.includes('play/source')) return Response.json({ status_code: 0, play_source: [{ key: 'search', value: 3 }] });
      if (url.includes('search/keyword')) return Response.json({ status_code: 0, inspire_search: ['示例'] });
      return Response.json({ status_code: 0, metrics: [metric('play_cnt', 16), metric('net_fans_cnt', -2)] });
    },
  });
  const reply = await app.send({ type: 'extract', platform: '抖音', period, concurrency: 2 });
  assert.equal(reply.ok, true, reply.error);
  const ui = popup(bg.local);
  await tick();
  return { result: reply.data, ui, urls };
}
const november = Date.parse('2026-11-15T12:00:00+08:00') / 1000;

test('抖音原始数字长 ID 跨页不丢位，明细、封面 ZIP 和补充请求对应同一作品', async () => {
  assert.equal(Number(longIdA), Number(longIdB));
  const title = '保留原文 "id":7461234567890123456 以及斜杠\\和引号"';
  const first = rawDouyinRow(longIdA, november, 5, title);
  const second = rawDouyinRow(longIdB, november - 1, 6);
  const duplicate = rawDouyinRow(JSON.stringify(longIdA), november, 9);
  const { result, ui, urls } = await extractRawPages([
    '{"status_code":0,"items":[' + first + '],"aweme_list":[{"item_id":' + longIdB + ',"duration":22000}],"has_more":1,"max_cursor":' + longIdB + '}',
    '{"status_code":0,"items":[' + second + ',' + duplicate + '],"aweme_list":[{"item_id":"' + longIdA + '","aweme_id":' + longIdA + ',"duration":11000}],"has_more":0}',
  ]);
  assert.equal(result.count, 2);
  assert.equal(result.rangeText, '2026.11.01-2026.11.30');
  assert.equal(result.posts[0].title, title);
  assert.deepEqual(Array.from(result.posts, p => [p.duration, p.plays]), [[11, 5], [22, 6]]);
  assert.match(result.warning, /去重 1 条/);
  assert.doesNotMatch(result.warning, /缺少有效 ID|缺少基础信息/);
  assert.equal(new URL(urls.filter(u => u.includes('work_list'))[1]).searchParams.get('max_cursor'), longIdB);
  const names = ['01_' + longIdA + '.jpg', '02_' + longIdB + '.jpg'];
  assert.deepEqual(Array.from(result.posts, p => p.coverFileName), names);
  for (const key of ['item_id', 'id']) {
    const ids = extraCalls(urls).map(url => new URL(url).searchParams.get(key)).filter(Boolean);
    assert.deepEqual(ids.sort(), [longIdA, longIdB]);
  }
  assert.equal(ui.elements.postCsv.disabled, false);
  assert.equal(ui.elements.zipCover.disabled, false);
  let csv, zip;
  ui.context.download = async (name, text) => { csv = text; return true; };
  ui.context.fetch = async () => mockCover([255,216,255,224,0,16,74,70,73,70,0,1,255,217], 'image/jpeg');
  ui.context.saveBlob = async (name, blob) => { zip = Buffer.from(await blob.arrayBuffer()); return true; };
  await ui.elements.postCsv.events.click();
  await ui.elements.zipCover.events.click();
  for (const name of names) {
    assert.ok(csv.includes(name));
    assert.ok(zip.includes(Buffer.from(name)));
  }
});

test('抖音两页 80 个数字长 ID 先保留准确身份，再按 11 月筛选并恢复两个下载按钮', async () => {
  const pages = [0, 1].map(page => {
    const rows = Array.from({ length: 40 }, (_, i) => {
      const index = page * 40 + i;
      const day = index < 20 ? '2026-12-05' : index < 60 ? '2026-11-09' : '2026-10-31';
      return rawDouyinRow(String(BigInt(longIdA) + BigInt(index)), Date.parse(day + 'T12:00:00+08:00') / 1000, index);
    });
    return '{"status_code":0,"items":[' + rows.join(',') + '],"has_more":' + (1 - page) + ',"max_cursor":40}';
  });
  const { result, ui, urls } = await extractRawPages(pages);
  assert.equal(result.count, 40);
  assert.equal(result.warning, '');
  assert.equal(result.posts[0].plays, 20);
  assert.equal(result.posts.at(-1).plays, 59);
  assert.equal(extraCalls(urls).length, 80);
  assert.equal(ui.elements.postCsv.disabled, false);
  assert.equal(ui.elements.zipCover.disabled, false);
});

test('抖音确实缺失或无效的作品 ID 不补猜，列表无有效作品时仅汇总可用', async () => {
  const rows = ['null', '0', 'false', '""'].map(id => rawDouyinRow(id, november, 1));
  const { result, ui, urls } = await extractRawPages(['{"status_code":0,"items":[' + rows.join(',') + '],"has_more":false}']);
  assert.equal(result.count, 0);
  assert.match(result.warning, /4 条作品缺少有效 ID.*ID 未返回 1 条，格式异常 3 条/);
  assert.equal(extraCalls(urls).length, 0);
  assert.equal(ui.elements.csv.disabled, false);
  assert.equal(ui.elements.postCsv.disabled, true);
  assert.equal(ui.elements.zipCover.disabled, true);
});

test('抖音长 ID 解析不改正文、统计值和普通字段，异常 JSON 仍按原规则重试', async () => {
  let n = 0;
  const title = 'test \\"id\\": 1234567890123456789';
  const raw = '{"id":1,"title":' + JSON.stringify(title) + ',"item_id":  ' + longIdA +
    ' ,"max_cursor":' + longIdB + ',"aweme_id": "' + longIdA + '","view_count":1234567890123456,"ratio":0.075}';
  const { context } = content(undefined, {
    setTimeout(fn, ms) { return setTimeout(fn, ms === 900 ? 0 : ms); },
    async fetch() { return new Response(++n === 1 ? '{"id":' : raw); },
  });
  const data = await context.axhr('https://example.test/works', undefined, { parseText: context.parseDouyinWorkList });
  assert.equal(n, 2);
  assert.equal(data.id, 1);
  assert.equal(data.item_id, longIdA);
  assert.equal(data.aweme_id, longIdA);
  assert.equal(data.max_cursor, longIdB);
  assert.equal(data.title, title);
  assert.equal(data.view_count, 1234567890123456);
  assert.equal(data.ratio, 0.075);
});

test('抖音 14 条月度明细与 80 条打乱顺序的时长记录按 aweme_id 精确关联', async () => {
  const pages = [0, 1].map(index => {
    const items = [], aweme_list = [];
    for (let i = index * 40; i < index * 40 + 40; i++) {
      const id = String(BigInt(longIdA) + BigInt(i));
      const alt = String(8000000000000000000n + BigInt(i));
      const day = i < 32 ? '2026-12-10' : i < 46 ? '2026-11-20' : '2026-10-15';
      items.push(rawDouyinRow(id, Date.parse(day + 'T12:00:00+08:00') / 1000, i));
      aweme_list.unshift('{"item_id":' + alt + ',"aweme_id":' + id + ',"duration":' + (i + 10) * 1000 + '}');
    }
    return '{"status_code":0,"items":[' + items + '],"aweme_list":[' + aweme_list + '],"has_more":' + (1 - index) + ',"max_cursor":40}';
  });
  const { result, urls } = await extractRawPages(pages);
  assert.equal(result.count, 14);
  assert.equal(result.warning, '');
  assert.deepEqual(Array.from(result.posts, p => p.duration), Array.from({ length: 14 }, (_, i) => i + 42));
  assert.equal(extraCalls(urls).length, 28);
  assert.equal(result.posts[0].coverFileName, '01_' + (BigInt(longIdA) + 32n) + '.jpg');
});

test('抖音未关联的时长记录不计作发布时间缺失，仅提示本期缺失的作品时长', async () => {
  const { result } = await douyinPages([{
    items: [douyinItem(1), douyinItem(2), { ...douyinItem(3), create_time: null }],
    aweme_list: [{ item_id: '11', aweme_id: '12', duration: 77000 },
      { item_id: '2', duration: 12000 }, { item_id: '13', duration: 88000 }],
  }]);
  assert.equal(result.count, 2);
  assert.deepEqual(Array.from(result.posts, p => p.duration), ['', 12]);
  assert.match(result.warning, /1 条作品.*发布时间/);
  assert.match(result.warning, /本期 1 篇作品.*时长/);
  assert.doesNotMatch(result.warning, /3 条作品.*发布时间/);
  assert.match(result.warning, /item_id 匹配 1 条，aweme_id 匹配 0 条/);
});

test('抖音冲突的时长标识不按顺序或近似整数匹配，不用其他作品 ID 补查', async () => {
  const { result, calls } = await douyinPages([{
    items: [douyinItem(longIdA), douyinItem(longIdB)],
    aweme_list: [{ item_id: longIdA, aweme_id: longIdB, duration: 55000 }],
  }]);
  assert.deepEqual(Array.from(result.posts, p => p.duration), ['', '']);
  const ids = extraCalls(calls).filter(u => u.includes('play/source')).map(u => new URL(u).searchParams.get('item_id'));
  assert.deepEqual(ids.sort(), [longIdA, longIdB]);
  assert.match(result.warning, /时长/);
});

test('抖音按 aweme_id 跨页补齐时长，仅有时长无任何作品基础记录时提示列表异常', async () => {
  const good = await douyinPages([
    { items: [douyinItem('1')], aweme_list: [{ aweme_id: '2', duration: 1000 }] },
    { items: [douyinItem('2')], aweme_list: [{ item_id: '1', duration: 2000 }] },
  ]);
  assert.deepEqual(Array.from(good.result.posts, p => p.duration), [2, 1]);
  assert.equal(good.result.warning, '');
  const lost = await douyinPages([{ aweme_list: [{ item_id: '22', duration: 33000 }] }]);
  assert.equal(lost.result.count, 0);
  assert.match(lost.result.warning, /基础信息.*不完整/);
});

test('抖音关联重复与矛盾的时长，只有唯一值可用', async () => {
  const { result } = await douyinPages([{
    items: [douyinItem(1), douyinItem(2)],
    aweme_list: [{ item_id: '1', duration: 10000 }, { item_id: '1', duration: 10000 },
      { item_id: '2', duration: 11000 }, { aweme_id: '2', duration: 44000 }],
  }]);
  assert.deepEqual(Array.from(result.posts, p => p.duration), [10, '']);
  assert.match(result.warning, /本期 1 篇作品.*时长/);
});

test('抖音 WebP 封面导出为 JPEG，ZIP 文件名与先下载的明细保持一致', async () => {
  const name = '01_' + longIdA + '.jpg';
  const local = storage({ lastResult: { ...sample, coverFolder: '月度作品封面', posts: [
    { coverUrl: 'https://cover.douyinpic.com/test', coverFileName: name },
  ] } });
  const actual = popup(local);
  await tick();
  const bytes = Buffer.from('RIFF....WEBPVP8 ');
  actual.context.fetch = async () => mockCover(bytes, 'image/webp');
  let closed = false, drawn = false;
  actual.context.createImageBitmap = async blob => {
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
    return { width: 160, height: 90, close() { closed = true; } };
  };
  actual.context.OffscreenCanvas = class {
    constructor(w, h) { assert.deepEqual([w,h], [160,90]); }
    getContext() { return { drawImage() { drawn = true; } }; }
    async convertToBlob({ type }) {
      assert.equal(type, 'image/jpeg');
      assert.ok(drawn);
      return new Blob([Buffer.from([255,216,255,224,0,16,74,70,73,70,0,1,255,217])], { type });
    }
  };
  const saved = [];
  actual.context.saveBlob = async (name, blob) => { saved.push(Buffer.from(await blob.arrayBuffer())); return true; };
  await actual.elements.zipCover.events.click();
  assert.ok(closed);
  assert.equal(saved.length, 1);
  const zip = saved[0];
  const start = 30 + zip.readUInt16LE(26) + zip.readUInt16LE(28);
  assert.ok(zip.includes(Buffer.from(name)));
  assert.equal(zip.subarray(start, start + 3).toString('hex'), 'ffd8ff');
});

test('抖音已有 JPEG 原样保留，WebP 解码失败不写入伪 JPEG', async () => {
  const local = storage({ lastResult: { ...sample, coverFolder: 'cover', posts: ['ok','bad'].map(key => ({
    coverUrl: 'https://cover.douyinpic.com/' + key, coverFileName: key + '.jpg',
  })) } });
  const ui = popup(local);
  await tick();
  const jpeg = Buffer.from([255,216,255,224,0,16,74,70,73,70,0,1,255,217]);
  ui.context.fetch = async url => mockCover(url.endsWith('/ok') ? jpeg : Buffer.from('RIFF....WEBPVP8 '));
  ui.context.createImageBitmap = async () => { throw Error('decode failed'); };
  let zip;
  ui.context.saveBlob = async (name, blob) => { zip = Buffer.from(await blob.arrayBuffer()); return true; };
  await ui.elements.zipCover.events.click();
  assert.ok(zip.includes(jpeg));
  assert.ok(!zip.includes(Buffer.from('bad.jpg')));
  assert.match(ui.elements.status.textContent, /已打包 1 张封面.*1 张失败/);
});
