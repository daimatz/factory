import { Config } from './config.js';
import { UserError } from './util.js';

export function serverOptions(config: Config, listen?: string, publicUrl?: string) {
  const address = listen ?? config.value.server.listen;
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(address);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535)
    throw new UserError('listen は host:port で指定してください');
  if (publicUrl) {
    const url = new URL(publicUrl);
    if (!['http:', 'https:'].includes(url.protocol))
      throw new UserError('public-url は HTTP(S) URL で指定してください');
    config.value.server.public_url = publicUrl.replace(/\/$/, '');
  } else if (
    (listen || address !== '127.0.0.1:8080') &&
    config.value.server.public_url === 'http://localhost:8080'
  ) {
    if (['0.0.0.0', '[::]'].includes(match[1]!))
      throw new UserError(
        '全インターフェースで待ち受ける場合は --public-url で利用者向け URL を指定してください',
      );
    config.value.server.public_url = `http://${address}`;
  }
  config.value.server.listen = address;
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
