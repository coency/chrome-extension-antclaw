// background.js —— MV3 后台服务工作线程
// 串行处理任务状态，避免多个标签页同时读取 running:false 后启动提取。
// 锁存入 storage，Service Worker 休眠/重启后仍可恢复；超时规则与弹窗一致。
const RUNNING_STALE_MS = 30 * 60 * 1000;
const SUPPORTED_PLATFORMS = ['抖音', '视频号', '哔哩哔哩'];
let taskQueue = Promise.resolve();

const STATE_KEYS = ['running', 'runningAt', 'runningId', 'runningTabId', 'runningPlatform', 'runningPeriod',
  'lastResultAtMap', 'lastFailureAtMap', 'lastError'];

function enqueue(work) {
  const job = taskQueue.then(work);
  taskQueue = job.catch(() => {}); // 本次异常由调用方处理，不阻塞后续任务。
  return job;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !['beginExtraction', 'endExtraction', 'extractionHeartbeat'].includes(msg.type)) return;
  if (!sender.tab || sender.tab.id == null) { sendResponse({ ok: false, error: '请从平台页面发起提取' }); return; }
  enqueue(() => updateExtraction(msg, sender.tab.id)).then(sendResponse, e => {
    sendResponse({ ok: false, error: String(e?.message || e) });
  });
  return true;
});

// 页面加载完成后确认原任务是否仍在。站内跳转或迟到的加载事件不能取消活跃任务。
async function checkSource(tabId, removed) {
  const v = await chrome.storage.local.get(['running', 'runningId', 'runningTabId']);
  if (!v.running || !v.runningId || v.runningTabId !== tabId) return;
  if (!removed) {
    try {
      const reply = await chrome.tabs.sendMessage(tabId, { type: 'checkExtraction', taskId: v.runningId });
      if (reply?.active) return;
    } catch (e) { /* 刷新或离开后，原脚本可能已销毁。 */ }
  }
  await enqueue(() => updateExtraction({
    type: 'endExtraction', taskId: v.runningId,
    error: removed ? '平台标签页已关闭，提取中断' : '平台页面已刷新或离开，提取中断',
  }, tabId));
}
chrome.tabs.onRemoved.addListener(tabId => {
  checkSource(tabId, true).catch(e => console.warn('无法检查已关闭的任务', e.message));
});
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'complete') checkSource(tabId, false).catch(e => console.warn('无法检查平台任务', e.message));
});

async function updateExtraction(msg, tabId) {
  const v = await chrome.storage.local.get(STATE_KEYS);
  const supportedTask = SUPPORTED_PLATFORMS.includes(v.runningPlatform);
  const failures = { ...v.lastFailureAtMap };
  // 兼容更新前单独保存在 lastError 中的失败时间。
  if (v.lastError?.at && SUPPORTED_PLATFORMS.includes(v.lastError.platform)) {
    const key = v.lastError.platform;
    failures[key] = Math.max(failures[key] || 0, v.lastError.at);
  }
  if (msg.type === 'beginExtraction') {
    if (!SUPPORTED_PLATFORMS.includes(msg.platform)) return { ok: false, error: '该平台暂未接入' };
    if (supportedTask && v.running && v.runningAt && Date.now() - v.runningAt < RUNNING_STALE_MS) {
      return { ok: false, busy: true, error: '已有提取任务正在运行，请等待完成' };
    }
    const successAt = v.lastResultAtMap?.[msg.platform] || 0;
    const failureAt = failures[msg.platform] || 0;
    const cooldown = Math.ceil((Math.max(successAt + 60000, failureAt + 5000) - Date.now()) / 1000);
    if (cooldown > 0) return { ok: false, cooldown, error: '请等待 ' + cooldown + ' 秒后再提取' };
    const taskId = crypto.randomUUID();
    await chrome.storage.local.set({ running: true, runningAt: Date.now(), runningId: taskId, runningTabId: tabId,
      runningPlatform: msg.platform, runningPeriod: msg.period, lastFailureAtMap: failures, lastError: null });
    return { ok: true, taskId };
  }
  if (!supportedTask || !v.running || v.runningId !== msg.taskId || v.runningTabId !== tabId) {
    return { ok: false, error: '提取任务已失效，请重新打开扩展查看最新状态' };
  }
  if (msg.type === 'extractionHeartbeat') {
    await chrome.storage.local.set({ runningAt: Date.now() });
    return { ok: true };
  }
  const platform = v.runningPlatform, period = v.runningPeriod, at = Date.now();
  const data = msg.data;
  const usable = data && (data.summaryCsv || (data.postCsv && Array.isArray(data.posts) && data.posts.length));
  const error = msg.error || (!usable ? '没有可下载的提取结果' : '');
  const result = error ? { ok: false, error } : { ok: true, data };
  const released = { running: false, runningId: null, runningTabId: null };
  const failureState = message => ({
    ...released, lastError: { message, platform, period, at }, lastFailureAtMap: { ...failures, [platform]: at },
  });
  const changes = error ? failureState(error) : {
    ...released, lastError: null, lastResult: data,
    lastResultAtMap: { ...v.lastResultAtMap, [platform]: at },
  };
  try { await chrome.storage.local.set(changes); }
  catch (e) {
    const reason = '结果写入本地存储失败（' + String(e?.message || e) + '）';
    if (result.ok) {
      result.persisted = false;
      data.warning = [data.warning, reason + '，仅在当前弹窗可下载，关闭后需要重新提取'].filter(Boolean).join('；');
    } else result.error += '，错误状态保存失败';
    try { await chrome.storage.local.set(failureState(error || (reason + '，本次结果未保存，请重新提取'))); }
    catch (e2) {
      try { await chrome.storage.local.set(released); } catch (e3) { /* 存储不可用时由超时机制恢复。 */ }
    }
  }
  const saved = result.ok && result.persisted !== false;
  const message = saved ? '提取完成，共 ' + data.count + ' 条单篇，可打开扩展下载 CSV'
    : result.ok ? '本次结果未保存，请在原弹窗下载，若已关闭请重新提取' : '提取失败，' + result.error;
  try { await chrome.runtime.sendMessage({ type: saved ? 'extractDone' : 'extractFailed', error: saved ? undefined : message }); }
  catch (e) { /* 没有打开的弹窗。 */ }
  createNotify(platform + '：' + message);
  return result;
}

function createNotify(message) {
  try {
    chrome.notifications.create({
      type: 'basic', iconUrl: chrome.runtime.getURL('icon128.png'),
      title: '爬爬蚁', message,
    }, (id) => { try { if (id) setTimeout(() => chrome.notifications.clear(id), 8000); } catch (e) {} });
  } catch (e) {}
}
