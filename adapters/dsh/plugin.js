import z from '@deepseek-ai/schemastery';
import { createRequire } from 'node:module';
import path from 'node:path';
import { install, inject as adapterInject } from './index.js';
import { createWebViewerProxy } from './web-proxy.js';
export { name } from './index.js';
export const inject = [...adapterInject, 'workingDirectory'];
const absolutePath = /^(?:$|(?:[A-Za-z]:[\\/]|\/|\\\\).*)$/;
const appendDefaultPath = (base, suffix) => base + (base.endsWith(path.sep) ? '' : path.sep) + suffix;
function resolveDefaultDataDir() {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA ? appendDefaultPath(process.env.LOCALAPPDATA, 'Retenixa') : '';
  }
  if (process.platform === 'darwin') {
    return process.env.HOME && path.isAbsolute(process.env.HOME) ? appendDefaultPath(process.env.HOME, 'Library/Application Support/Retenixa') : '';
  }
  if (process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME)) {
    return appendDefaultPath(process.env.XDG_DATA_HOME, 'retenixa');
  }
  return process.env.HOME && path.isAbsolute(process.env.HOME) ? appendDefaultPath(process.env.HOME, '.local/share/retenixa') : '';
}
const defaultDataDir = resolveDefaultDataDir();
export const Config = z.object({
  command: z.string().pattern(absolutePath).default('').description('Retenixa 可执行文件的绝对路径').volatile(),
  dataDir: z.string().pattern(absolutePath).default(defaultDataDir).description('共享数据目录的绝对路径；默认使用当前平台的用户数据目录，与其他客户端共享记忆时保持一致').volatile(),
});
export const usage = '在下方设置 Retenixa 可执行文件；数据目录默认使用当前平台的用户数据目录，需要共享记忆时与其他客户端保持一致。项目目录自动跟随各会话的当前工作目录，无需填写工作区路径。保存后重新连接已打开的会话，同时可供左侧栏 Retenixa 查看器使用；同一作用域只保留一份 Retenixa 接入。';
export async function apply(ctx, config) {
  const requireHost = createRequire(import.meta.url);
  let unmount, accepted, disposed = false, serial = Promise.resolve();
  const readValues = () => ({
    command: config.command.get() ?? '',
    dataDir: config.dataDir.get() ?? '',
  });
  let webSignature = JSON.stringify(readValues());
  const webProxy = createWebViewerProxy({
    getConfig: readValues,
    logger: ctx.logger,
  });
  async function reconcile() {
    if (disposed) return;
    const values = readValues();
    const signature = JSON.stringify(values);
    if (signature === accepted) return;
    if (unmount) {
      await unmount();
      unmount = undefined;
    }
    accepted = signature;
    // 等待旧工具释放期间，父作用域可能已经开始卸载。
    if (disposed || ctx.fiber.isLive === false || !values.command || !values.dataDir) return;
    let ready;
    try {
      // 旧版 inject 先写注册表再检查卸载状态，让父 effect 在注入前检查。
      unmount = ctx.effect(() => {
        const child = ctx.inject(adapterInject, async function retenixaSessionTools(scope) {
          await install(scope, values, requireHost);
        });
        ready = Promise.resolve(child);
        // 逆序清理：先等安装结束，再释放子作用域。安装错误仍由 schedule 报告。
        return [child.dispose, () => Promise.allSettled([ready])];
      });
    } catch (error) {
      if (error?.code === 'INACTIVE_EFFECT') return;
      throw error;
    }
    await ready;
  }
  const schedule = () => {
    serial = serial.then(reconcile).catch(error => ctx.logger.error(error));
    return serial;
  };
  ctx.on('loader/volatile-update', () => {
    const nextSignature = JSON.stringify(readValues());
    if (nextSignature !== webSignature) {
      webSignature = nextSignature;
      webProxy.reset();
    }
    schedule();
  });
  ctx.effect(() => async () => { disposed = true; await webProxy.dispose(); await serial; });
  ctx.inject(['settings'], child => child.effect(() => child.settings.configure({auto: false}, ctx.fiber)));
  ctx.inject(['webServer'], webCtx => webProxy.mount(webCtx));
  await schedule();
}
