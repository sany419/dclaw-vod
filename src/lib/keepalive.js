/**
 * 全局 fetch 连接保活。
 *
 * 采集 / 海报 / 豆瓣 / feed 等回源都用全局 fetch（undici），默认连接保活时间很短，
 * 高峰期每个请求都要重新 TCP（https 还要 TLS）握手。这里把全局 dispatcher 换成
 * 保活 30 秒、每源最多 64 条连接的 Agent，所有 fetch 调用点自动受益，不用逐处改。
 *
 * 不引入 undici 依赖（NAS 上只挂载代码、没有 node_modules 更新时也不能挂）：
 * Node 内置的 undici 全局 dispatcher 可通过 Symbol.for('undici.globalDispatcher.1')
 * 拿到，其 constructor 就是 Agent（或 EnvHttpProxyAgent，保留代理环境变量行为）。
 * 拿不到 / 构造失败就静默跳过，保持默认行为。FETCH_KEEPALIVE=0 可关闭。
 */
let done = false;

export function enableFetchKeepAlive(log) {
  if (done || process.env.FETCH_KEEPALIVE === '0') return false;
  done = true;
  // Node 22 的 undici 全局 dispatcher 是懒初始化的：第一次 fetch 之前拿不到。
  // 拿不到就每 5 秒重试（最多 5 分钟），等业务第一次回源后自动装上。
  if (!globalThis[Symbol.for('undici.globalDispatcher.1')]) {
    let tries = 0;
    const timer = setInterval(() => {
      if (globalThis[Symbol.for('undici.globalDispatcher.1')] || ++tries > 60) {
        clearInterval(timer);
        if (tries <= 60) { done = false; enableFetchKeepAlive(log); }
      }
    }, 5000);
    timer.unref();
    return false;
  }
  try {
    const sym = Symbol.for('undici.globalDispatcher.1');
    const current = globalThis[sym];
    const AgentCtor = current && current.constructor;
    if (typeof AgentCtor !== 'function') return false;
    const agent = new AgentCtor({
      keepAliveTimeout: Number(process.env.FETCH_KEEPALIVE_MS || 30000),
      keepAliveMaxTimeout: 60000,
      connections: 64,
    });
    globalThis[sym] = agent;
    log?.info?.('全局 fetch 连接保活已开启（30s / 64 连接）');
    return true;
  } catch (err) {
    log?.warn?.('fetch 连接保活开启失败，保持默认：' + (err && err.message));
    return false;
  }
}
