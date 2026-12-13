/** Pin release binaries independently of the npm registry and the runner's PATH. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const tag = 'v1.14.5-svn.2';
const assets = {
  'win-x64': ['opencodereview-windows-amd64.exe', 'b563f605f6e7ccb01a184130e84bc2beb1644d3c22150446f1bb809750178eda'],
  'macos-arm64': ['opencodereview-darwin-arm64', 'c1d8ae39b2637f6d6867af3787057e500a33dfc5e03268513e5a5cdbf840ba8f'],
  'macos-x64': ['opencodereview-darwin-amd64', '0897d1cf74279bdd75449f613e6b5f5f20c7b458f4820171b3606853215ee646'],
  'linux-x64': ['opencodereview-linux-amd64', '265f2b45395d2a63c1b657856871682b4190537a7804c6e408fd7e84c8aa5ba1'],
  'linux-arm64': ['opencodereview-linux-arm64', '9e6e1a8b4f5e3ab43a7bc4c5c45cedb096ecf655b64b3412e7699a64f4ec0c8c'],
};
const [command, target, path] = process.argv.slice(2);
if (!['fetch', 'verify'].includes(command) || !Object.hasOwn(assets, target) || !path) {
  throw new Error('Usage: node scripts/release-ocr.mjs <fetch|verify> <target> <binary-path>');
}
const [asset, expected] = assets[target];
const binary = resolve(path);
function verifyDigest(bytes) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`OCR SHA-256 mismatch (${target}): expected ${expected}, got ${actual}`);
  console.log(`OCR ${target} SHA-256: ${actual}`);
}

if (command === 'fetch') {
  const url = `https://github.com/smallfishworld/open-code-review-svn/releases/download/${tag}/${asset}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Download of ${asset} failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  verifyDigest(bytes);
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, bytes, { flag: 'wx', mode: 0o755 });
} else {
  verifyDigest(readFileSync(binary));
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 15_000 }).trim();
  if (!version.split(/\s+/).includes(tag)) {
    throw new Error(`Expected OCR ${tag}, got: ${version}`);
  }
  console.log(version);
}
