import { Config } from './config.js';
import { UserError } from './util.js';

export function serverOptions(config: Config) {
  const address = config.value.server.listen;
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(address);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535)
    throw new UserError('listen は host:port で指定してください');
  if (!['http:', 'https:'].includes(new URL(config.value.server.public_url).protocol))
    throw new UserError('server.public_url は HTTP(S) URL で指定してください');
  if (address !== '127.0.0.1:8080' && config.value.server.public_url === 'http://localhost:8080') {
    if (['0.0.0.0', '[::]'].includes(match[1]!))
      throw new UserError(
        '全インターフェースで待ち受ける場合は server.public_url に利用者向け URL を設定してください',
      );
    config.value.server.public_url = `http://${address}`;
  }
  config.value.server.public_url = config.value.server.public_url.replace(/\/$/, '');
  return { host: match[1]!.replace(/^\[|\]$/g, ''), port: Number(match[2]) };
}

export async function startBrowserSetup<T>(start: (port: number) => Promise<T>): Promise<T> {
  try {
    return await start(8787);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    return start(0);
  }
}
