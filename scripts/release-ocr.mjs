/** Pin release binaries independently of the npm registry and the runner's PATH. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const tag = 'v1.14.5-svn.3';
const assets = {
  'win-x64': ['opencodereview-windows-amd64.exe', '340275b02b98659b0bec7efac60c3e66d1e5c7714f86b0b729324d489fda0d2b'],
  'macos-arm64': ['opencodereview-darwin-arm64', 'a1fdafe87c3afaf73e06ece7439229d4c69523ea61314dcc6beb5693a01dcf31'],
  'macos-x64': ['opencodereview-darwin-amd64', 'affdb0a83f76c4c0c4ef749817aa85678157a52106eb4f81c026090d736f0903'],
  'linux-x64': ['opencodereview-linux-amd64', 'd14af7995af57ae3479e52e957e90f1fd90f7789c1208f3fec461e2aab6a7702'],
  'linux-arm64': ['opencodereview-linux-arm64', '59613f472106394fca7daadfbfb91591903cd362cecf1ab8a0890354a490f2f9'],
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
