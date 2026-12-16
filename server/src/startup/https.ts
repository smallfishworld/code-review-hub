import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

/** Never downgrade a partially configured HTTPS listener to plain HTTP. */
export function readHttpsOptions(env: NodeJS.ProcessEnv, webDist: string | null) {
  const cert = env.HTTPS_CERT_FILE?.trim();
  const key = env.HTTPS_KEY_FILE?.trim();
  if (!env.HTTPS_CERT_FILE && !env.HTTPS_KEY_FILE) return;
  if (!cert || !key) throw new Error('HTTPS_CERT_FILE 和 HTTPS_KEY_FILE 必须同时配置');
  if (webDist) {
    const path = relative(realpathSync(webDist), realpathSync(key));
    if (!isAbsolute(path) && !path.startsWith(`..${sep}`) && path !== '..') {
      throw new Error('HTTPS_KEY_FILE 不能放在 web/dist 静态资源目录中');
    }
  }
  return { cert: readFileSync(cert), key: readFileSync(key) };
}
