import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createAppInstaller } from '../../web/src/utils/appInstall';

function setup(secure = true, install?: () => Promise<void>, standalone = false) {
  const browser = Object.assign(new EventTarget(), {
    isSecureContext: secure,
    navigator: { install },
    matchMedia: () => Object.assign(new EventTarget(), { matches: standalone }),
  });
  const app = createAppInstaller(browser as unknown as Window);
  const offer = () => {
    const event = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), {
      prompt: vi.fn(async () => {}),
      userChoice: Promise.resolve({ outcome: 'dismissed' }),
    });
    browser.dispatchEvent(event);
    return event;
  };
  return { app, browser, offer };
}

it('explains insecure LAN HTTP instead of promising a native prompt', async () => {
  const native = vi.fn(async () => {});
  const { app, offer } = setup(false, native);
  const event = offer();
  expect(app.state()).toBe('insecure');
  await app.request();
  expect(native).not.toHaveBeenCalled();
  expect(event.prompt).not.toHaveBeenCalled();
});

it('consumes the Chrome offer once, including across login and dismissal', async () => {
  const { app, browser, offer } = setup();
  expect(app.state()).toBe('help');
  const unsub = app.subscribe(vi.fn());
  const first = offer();
  expect(first.defaultPrevented).toBe(true);
  unsub();
  app.subscribe(vi.fn());
  expect(app.state()).toBe('ready');
  await Promise.all([app.request(), app.request()]);
  expect(first.prompt).toHaveBeenCalledTimes(1);
  expect(app.state()).toBe('help');
  offer();
  expect(app.state()).toBe('ready');
  browser.dispatchEvent(new Event('appinstalled'));
  expect(app.state()).toBe('hidden');
});

it('calls the current-page API synchronously, never double-prompts, and supports retry', async () => {
  const native = vi.fn(async () => {}).mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
  const { app, offer } = setup(true, native);
  const fallback = offer();
  const attempt = app.request();
  expect(native).toHaveBeenCalledWith();
  expect(app.state()).toBe('busy');
  await app.request();
  await expect(attempt).rejects.toMatchObject({ name: 'AbortError' });
  expect(app.state()).toBe('ready');
  await app.request();
  expect(native).toHaveBeenCalledTimes(2);
  expect(fallback.prompt).not.toHaveBeenCalled();
  expect(app.state()).toBe('hidden');
  expect(setup(true, native, true).app.state()).toBe('hidden');
});

it('keeps the linked app identity, scope and install icons usable from deep links', () => {
  const html = readFileSync('web/index.html', 'utf8');
  const link = html.match(/<link [^>]*rel="manifest"[^>]*>/)?.[0];
  expect(link).toContain('href="/manifest.webmanifest"');
  expect(link).toContain('crossorigin="use-credentials"');
  const manifest = JSON.parse(readFileSync('web/public/manifest.webmanifest', 'utf8'));
  expect(manifest).toMatchObject({ id: '/', scope: '/', start_url: '/', display: 'standalone' });
  expect(manifest.name).toBeTruthy();
  for (const size of [192, 512]) {
    const icon = manifest.icons.find((i: { sizes: string; purpose: string }) =>
      i.sizes === `${size}x${size}` && i.purpose === 'any');
    expect(icon.type).toBe('image/png');
    const png = readFileSync(`web/public${icon.src}`);
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size]);
  }
});
