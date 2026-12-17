// Shared, non-cached POS server/DB status. One monitor per browser document.
export const INITIAL_CONNECTION = Object.freeze({ status: 'checking', online: false, reason: 'checking' });

export function createPosConnectionMonitor(browser, options = {}) {
  const { timeoutMs = 5000, onlineIntervalMs = 3000, offlineIntervalMs = 2000, hiddenIntervalMs = 10000, reuseMs = 750 } = options;
  let snapshot = INITIAL_CONNECTION, checkedAt = null, started = false, active = null, timer = null, sequence = 0;
  const subscribers = new Set();
  let failures = 0, successes = 0;

  function accept(result) {
    if (result.status === 'online') {
      failures = 0;
      successes++;
      if (snapshot.status === 'checking' || successes >= 2) publish('online', 'healthy');
    } else {
      successes = 0;
      failures++;
      if (failures >= 3) publish('offline', result.reason);
    }
  }

  function publish(status, reason) {
    if (snapshot.status === status && snapshot.reason === reason) return;
    snapshot = Object.freeze({ status, online: status === 'online', reason });
    try { browser.localStorage.setItem('pos_server_online', snapshot.online ? '1' : '0'); } catch (_) {}
    for (const listener of subscribers) listener();
    browser.dispatchEvent(new browser.CustomEvent('pos:server-status', { detail: snapshot }));
  }

  function cancelActive() {
    if (!active) return;
    const previous = active;
    active = null;
    previous.finish({ status: 'offline', reason: 'network' });
    previous.controller.abort();
  }

  function schedule() {
    browser.clearTimeout(timer);
    // Browser offline events wake the monitor immediately on reconnection.
    if (!started || browser.navigator.onLine === false) return;
    const delay = browser.document.hidden ? hiddenIntervalMs : snapshot.online ? onlineIntervalMs : offlineIntervalMs;
    timer = browser.setTimeout(() => { check(true); }, delay);
  }

  function offline() {
    cancelActive();
    failures = 0;
    successes = 0;
    checkedAt = Date.now();
    publish('offline', 'network');
    schedule();
  }

  async function probe(signal) {
    try {
      const response = await browser.fetch('/api/admin/store?_pos_health=' + Date.now() + '-' + (++sequence), {
        method: 'GET', cache: 'no-store', credentials: 'same-origin', signal,
        headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'X-POS-Health-Check': '1' },
      });
      if (!response.ok) return { status: 'offline', reason: 'server' };
      const data = await response.json();
      return data.online === true && data.database === true
        ? { status: 'online', reason: 'healthy' }
        : { status: 'offline', reason: data.database === false ? 'database' : 'server' };
    } catch (_) { return { status: 'offline', reason: 'server' }; }
  }

  function check(force = false) {
    if (browser.navigator.onLine === false) {
      offline();
      return Promise.resolve(false);
    }
    if (active) return active.promise;
    if (!force && checkedAt !== null && Date.now() - checkedAt < reuseMs) return Promise.resolve(snapshot.online);
    browser.clearTimeout(timer);
    const request = { controller: new AbortController(), finish: null, promise: null };
    active = request;
    let deadlineTimer;
    // Bound the entire check, including JSON parsing and service workers
    // which do not propagate a caller's AbortSignal to their network request.
    const deadline = new Promise(resolve => {
      request.finish = resolve;
      deadlineTimer = browser.setTimeout(() => {
        resolve({ status: 'offline', reason: 'timeout' });
        request.controller.abort();
      }, timeoutMs);
    });
    request.promise = Promise.race([probe(request.controller.signal), deadline]).then(result => {
      if (active !== request) return snapshot.online;
      active = null;
      checkedAt = Date.now();
      if (browser.navigator.onLine === false) publish('offline', 'network');
      else accept(result);
      schedule();
      return snapshot.online;
    }).finally(() => browser.clearTimeout(deadlineTimer));
    return request.promise;
  }

  const wake = () => { if (!browser.document.hidden) check(true); };
  const online = () => { check(true); };
  const visibility = () => { if (!browser.document.hidden) check(true); else schedule(); };

  function start() {
    if (started) return;
    started = true;
    browser.addEventListener('online', online);
    browser.addEventListener('offline', offline);
    browser.addEventListener('focus', wake);
    browser.addEventListener('pageshow', wake);
    browser.document.addEventListener('visibilitychange', visibility);
    check(true);
  }

  function stop() {
    started = false;
    browser.clearTimeout(timer);
    cancelActive();
    browser.removeEventListener('online', online);
    browser.removeEventListener('offline', offline);
    browser.removeEventListener('focus', wake);
    browser.removeEventListener('pageshow', wake);
    browser.document.removeEventListener('visibilitychange', visibility);
  }

  return { start, stop, check, getSnapshot: () => snapshot,
    subscribe(listener) { subscribers.add(listener); return () => subscribers.delete(listener); } };
}

let sharedMonitor;
function getMonitor() {
  if (typeof window === 'undefined') return null;
  if (!sharedMonitor) {
    sharedMonitor = window.__bdmPosConnectionMonitor || createPosConnectionMonitor(window);
    window.__bdmPosConnectionMonitor = sharedMonitor;
  }
  return sharedMonitor;
}

export function startPosConnection() { getMonitor()?.start(); }
export function getPosConnectionSnapshot() { return getMonitor()?.getSnapshot() || INITIAL_CONNECTION; }
export function getPosConnectionServerSnapshot() { return INITIAL_CONNECTION; }
export function subscribePosConnection(listener) { return getMonitor()?.subscribe(listener) || (() => {}); }
export function checkPosConnection(force = false) {
  const monitor = getMonitor();
  if (!monitor) return Promise.resolve(false);
  monitor.start();
  return monitor.check(force);
}
