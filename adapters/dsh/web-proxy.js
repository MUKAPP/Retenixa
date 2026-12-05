import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cleanedEnv } from './index.js';

export const WEB_PROXY_PREFIX = '/retenixa-ui';
const STATUS_SUBPATH = '/_dsh-status';
const STARTUP_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_STDOUT_BUFFER = 16 * 1024;
const MAX_STDERR_BUFFER = 4 * 1024;
const MAX_REWRITE_BYTES = 2 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function probeStatus(port, token) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/api/v1/source', method: 'HEAD',
      headers: { host: '127.0.0.1:' + port, ...(token ? { authorization: 'Bearer ' + token } : {}) },
      timeout: 2000 }, response => { response.resume(); resolve(response.statusCode); });
    request.once('timeout', () => request.destroy(new Error('鉴权握手超时')));
    request.once('error', reject);
    request.end();
  });
}

function sendJson(res, status, payload, headOnly = false) {
  if (res.headersSent || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : body);
}

function sendText(res, status, text, extraHeaders = {}, headOnly = false) {
  if (res.headersSent || res.destroyed) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : body);
}

function rewriteCsp(value) {
  const raw = Array.isArray(value) ? value.join(', ') : String(value);
  if (/\bframe-ancestors\b/i.test(raw)) {
    return raw.replace(/\bframe-ancestors\s+'none'/i, "frame-ancestors 'self'");
  }
  return `${raw}; frame-ancestors 'self'`;
}

function rewriteResponseHeaders(upstreamHeaders, omitContentLength = false) {
  const out = {};
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (omitContentLength && lower === 'content-length') continue;
    if (lower === 'x-frame-options') continue;
    if (lower === 'content-security-policy') {
      out['content-security-policy'] = rewriteCsp(value);
      continue;
    }
    out[lower] = value;
  }
  out['x-frame-options'] = 'SAMEORIGIN';
  if (!out['content-security-policy']) {
    out['content-security-policy'] = "frame-ancestors 'self'";
  }
  return out;
}

// Keep compatibility with retenixa.exe builds created before web/ switched to relative paths and data-theme sync.
function rewriteCompatAsset(subpath, contentType, text) {
  if (subpath === '/' && contentType.startsWith('text/html')) {
    return text
      .replace('href="/style.css"', 'href="./style.css"')
      .replace('src="/app.js"', 'src="./app.js"')
      .replace('<a class="brand" href="/">', '<a class="brand" href="./">');
  }
  if (
    subpath === '/app.js' &&
    (contentType.startsWith('text/javascript') || contentType.startsWith('application/javascript'))
  ) {
    let rewritten = text
      .replace(/new URL\(path,\s*location\.origin\)/, 'new URL(path, document.baseURI)')
      .replace(/url\(\s*['"]\/api\/v1\/['"]\s*\+\s*path\s*,\s*query\s*\)/, "url('api/v1/' + path, query)");
    if (!rewritten.includes('MutationObserver') && rewritten.includes('function syncThemeButton')) {
      rewritten +=
        "\nif (typeof MutationObserver === 'function') { new MutationObserver(() => syncThemeButton()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] }); }\n";
    }
    return rewritten;
  }
  return text;
}

function killQuietly(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill();
  } catch {
    // Process may have already exited.
  }
}

export function createWebViewerProxy({ getConfig, logger }) {
  let disposed = false;
  let generation = 0;
  let active = null;
  let starting = null;
  let inFlightChild = null;
  let idleTimer = null;

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function touchIdle() {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      stopActive();
    }, IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  }

  function stopActive() {
    clearIdleTimer();
    if (active) {
      const target = active;
      active = null;
      killQuietly(target.child);
    }
  }

  function reset() {
    generation += 1;
    starting = null;
    if (inFlightChild) {
      const pending = inFlightChild;
      inFlightChild = null;
      killQuietly(pending);
    }
    stopActive();
  }

  async function dispose() {
    disposed = true;
    reset();
  }

  function readConfig() {
    const raw = getConfig() ?? {};
    const command = typeof raw.command === 'string' ? raw.command : '';
    const dataDir = typeof raw.dataDir === 'string' ? raw.dataDir : '';
    if (!command || !path.isAbsolute(command)) {
      return {
        ok: false,
        state: 'unconfigured',
        message: '尚未配置 Retenixa 可执行文件的绝对路径，请在插件详情页填写并保存。',
      };
    }
    if (!dataDir || !path.isAbsolute(dataDir)) {
      return {
        ok: false,
        state: 'unconfigured',
        message: '尚未配置 Retenixa 共享数据目录的绝对路径，请在插件详情页填写并保存。',
      };
    }
    return { ok: true, command, dataDir, signature: JSON.stringify([command, dataDir]) };
  }

  function startProcess(cfg, startGen) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let probing = false;
      let child;
      const token = randomBytes(32).toString('hex');
      const fail = (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (inFlightChild === child) inFlightChild = null;
        killQuietly(child);
        reject(new Error(message));
      };
      try {
        child = spawn(cfg.command, ['web', '--require-web-token', '--port', '0', '--data-dir', cfg.dataDir], {
          env: cleanedEnv({ RETENIXA_WEB_TOKEN: token }),
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(new Error(`无法启动 Retenixa 查看器：${error.message}`));
        return;
      }
      inFlightChild = child;

      const timer = setTimeout(() => {
        const detail = stderrBuf.trim();
        fail(detail ? `启动 Retenixa 查看器超时：${detail}` : '启动 Retenixa 查看器超时。');
      }, STARTUP_TIMEOUT_MS);
      timer.unref?.();

      const onStdout = async (chunk) => {
        if (settled || probing) return;
        if (stdoutBuf.length < MAX_STDOUT_BUFFER) {
          stdoutBuf += chunk.toString('utf8');
        }
        const match = stdoutBuf.match(/http:\/\/(127\.0\.0\.1:(\d+))\//);
        if (!match) return;
        probing = true;
        try {
          if (await probeStatus(Number(match[2])) !== 401) {
            throw new Error('核心未拒绝缺少访问能力的请求，请升级核心');
          }
          const authorized = await probeStatus(Number(match[2]), token);
          if (authorized === 401 || authorized === 403) {
            throw new Error('核心未接受私有访问能力，请核对核心版本');
          }
        } catch (error) {
          fail('Retenixa 查看器鉴权握手失败：' + error.message);
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.off('data', onStdout);
        child.stderr?.off('data', onStderr);
        child.stdout?.resume();
        child.stderr?.resume();
        if (inFlightChild === child) inFlightChild = null;

        if (disposed || startGen !== generation) {
          killQuietly(child);
          reject(new Error('Retenixa 配置已更新或插件已卸载，请重试。'));
          return;
        }
        stopActive();
        const instance = {
          child,
          authority: match[1],
          port: Number(match[2]),
          token,
          dataDir: cfg.dataDir,
          signature: cfg.signature,
        };
        active = instance;
        child.once('exit', () => {
          if (active === instance) {
            active = null;
            clearIdleTimer();
          }
        });
        touchIdle();
        resolve(instance);
      };

      const onStderr = (chunk) => {
        if (settled) return;
        if (stderrBuf.length < MAX_STDERR_BUFFER) {
          stderrBuf += chunk.toString('utf8');
        }
      };

      child.stdout?.on('data', onStdout);
      child.stderr?.on('data', onStderr);
      child.once('error', (error) => {
        fail(`无法启动 Retenixa 查看器：${error.message}`);
      });
      child.once('exit', (code, signal) => {
        if (settled) return;
        const detail = stderrBuf.trim();
        const reason = detail || (signal ? `进程被信号 ${signal} 终止` : `进程已退出（退出码 ${code ?? '未知'}）`);
        fail(`Retenixa 查看器启动失败：${reason}`);
      });
    });
  }

  async function ensureRunning() {
    if (disposed) {
      return { ok: false, state: 'error', message: 'Retenixa 插件已停用。' };
    }
    const cfg = readConfig();
    if (!cfg.ok) {
      reset();
      return cfg;
    }
    if (active && active.signature === cfg.signature && active.child.exitCode === null && !active.child.killed) {
      touchIdle();
      return { ok: true, instance: active };
    }
    if (active && active.signature !== cfg.signature) {
      stopActive();
    }
    if (starting && starting.signature === cfg.signature) {
      try {
        const instance = await starting.promise;
        return { ok: true, instance };
      } catch (error) {
        return { ok: false, state: 'error', message: error.message };
      }
    }
    if (starting && starting.signature !== cfg.signature) {
      reset();
    }
    const startGen = generation;
    const promise = startProcess(cfg, startGen);
    const entry = { promise, signature: cfg.signature };
    starting = entry;
    try {
      const instance = await promise;
      return { ok: true, instance };
    } catch (error) {
      logger?.warn?.('retenixa web viewer failed to start', error);
      return { ok: false, state: 'error', message: error.message };
    } finally {
      if (starting === entry) starting = null;
    }
  }

  function proxyToUpstream(req, res, upstream, subpath, search) {
    const headOnly = req.method === 'HEAD';
    const headers = {
      host: upstream.authority,
      authorization: 'Bearer ' + upstream.token,
      accept: req.headers.accept ?? '*/*',
    };
    if (typeof req.headers['accept-language'] === 'string') {
      headers['accept-language'] = req.headers['accept-language'];
    }

    const upstreamReq = http.request(
      {
        host: '127.0.0.1',
        port: upstream.port,
        method: req.method,
        path: `${subpath}${search}`,
        headers,
        timeout: REQUEST_TIMEOUT_MS,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const contentType = String(upstreamRes.headers['content-type'] ?? '').toLowerCase();
        const shouldCompatRewrite =
          !headOnly &&
          statusCode === 200 &&
          ((subpath === '/' && contentType.startsWith('text/html')) ||
            (subpath === '/app.js' &&
              (contentType.startsWith('text/javascript') || contentType.startsWith('application/javascript'))));

        if (!shouldCompatRewrite) {
          if (res.headersSent || res.destroyed) {
            upstreamRes.resume();
            return;
          }
          res.writeHead(statusCode, rewriteResponseHeaders(upstreamRes.headers, false));
          if (headOnly) {
            upstreamRes.resume();
            res.end();
            return;
          }
          const abortDownstream = () => {
            if (!res.writableEnded && !res.destroyed) res.destroy();
          };
          upstreamRes.on('error', abortDownstream);
          upstreamRes.on('aborted', abortDownstream);
          upstreamRes.pipe(res);
          return;
        }

        const chunks = [];
        let total = 0;
        let finished = false;
        const failBuffered = (message) => {
          if (finished) return;
          finished = true;
          if (!res.headersSent) {
            sendJson(res, 502, { error: message });
          } else if (!res.destroyed) {
            res.destroy();
          }
        };
        upstreamRes.on('data', (chunk) => {
          if (finished) return;
          total += chunk.length;
          if (total > MAX_REWRITE_BYTES) {
            upstreamRes.destroy();
            failBuffered('Retenixa 查看器资源超过大小限制。');
            return;
          }
          chunks.push(chunk);
        });
        upstreamRes.on('end', () => {
          if (finished || res.headersSent || res.destroyed) return;
          finished = true;
          const rewritten = rewriteCompatAsset(subpath, contentType, Buffer.concat(chunks).toString('utf8'));
          const body = Buffer.from(rewritten, 'utf8');
          const outHeaders = rewriteResponseHeaders(upstreamRes.headers, true);
          outHeaders['content-length'] = String(body.length);
          res.writeHead(statusCode, outHeaders);
          res.end(body);
        });
        upstreamRes.on('aborted', () => failBuffered('读取 Retenixa 查看器响应被中断。'));
        upstreamRes.on('error', () => failBuffered('读取 Retenixa 查看器响应失败。'));
      },
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('upstream timeout'));
    });
    upstreamReq.on('error', () => {
      if (active === upstream && (upstream.child.exitCode !== null || upstream.child.killed)) {
        active = null;
        clearIdleTimer();
      }
      sendJson(res, 502, { error: 'Retenixa 查看器上游连接中断，请重试。' }, headOnly);
    });

    res.on('close', () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });

    upstreamReq.end();
  }

  function mount(webCtx) {
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: WEB_PROXY_PREFIX,
          handler: async (req, res) => {
            const headOnly = req.method === 'HEAD';
            const admission = webCtx.connection.admit(req);
            if ('rejection' in admission) {
              sendText(res, admission.rejection, admission.rejection === 401 ? 'unauthorized' : 'forbidden', {}, headOnly);
              return;
            }
            if (admission.peer.principal.kind !== 'owner') {
              sendText(res, 403, 'forbidden', {}, headOnly);
              return;
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' }, headOnly);
              return;
            }

            let parsed;
            try {
              parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
            } catch {
              sendText(res, 400, 'bad request', {}, headOnly);
              return;
            }

            if (parsed.pathname === WEB_PROXY_PREFIX) {
              res.writeHead(302, {
                location: `retenixa-ui/${parsed.search}`,
                'cache-control': 'no-store',
              });
              res.end();
              return;
            }
            if (!parsed.pathname.startsWith(`${WEB_PROXY_PREFIX}/`)) {
              sendText(res, 404, 'not found', {}, headOnly);
              return;
            }

            const subpath = parsed.pathname.slice(WEB_PROXY_PREFIX.length);
            const result = await ensureRunning();
            if (subpath === STATUS_SUBPATH) {
              if (result.ok) {
                sendJson(res, 200, { ok: true, state: 'ready', dataDir: result.instance.dataDir }, headOnly);
              } else {
                sendJson(res, 200, { ok: false, state: result.state, message: result.message }, headOnly);
              }
              return;
            }

            if (!result.ok) {
              sendJson(res, 503, { error: result.message, state: result.state }, headOnly);
              return;
            }

            touchIdle();
            proxyToUpstream(req, res, result.instance, subpath, parsed.search);
          },
        }),
      'retenixa-dsh-adapter: web viewer proxy',
    );
  }

  return { mount, reset, dispose };
}
