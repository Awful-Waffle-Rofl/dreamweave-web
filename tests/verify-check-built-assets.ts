import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs tool, no types
import { findMissingFonts, findSourceFonts } from '../tools/check-built-assets.mjs';

let root: string;
let assets: string;
const touch = (p: string) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, 'x'); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'built-assets-'));
  assets = join(root, 'dist/web/assets');
  mkdirSync(assets, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('check-built-assets', () => {
  it('finds source fonts under packages/*/src only', () => {
    touch(join(root, 'packages/a/src/x/foo.woff2'));
    touch(join(root, 'packages/a/dist/ignored.woff2'));
    expect(findSourceFonts(root).map((p: string) => p.slice(root.length + 1))).toEqual(['packages/a/src/x/foo.woff2']);
  });
  it('passes a font with a hashed emitted copy', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    touch(join(assets, 'foo-AbC123_x.woff2'));
    expect(findMissingFonts(root, assets)).toEqual([]);
  });
  it('fails a font that was never emitted', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    expect(findMissingFonts(root, assets)).toHaveLength(1);
  });
  it('does not count a hashed name with a different stem', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    touch(join(assets, 'foobar-AbC123.woff2'));
    touch(join(assets, 'other-foo-AbC123.woff2'));
    expect(findMissingFonts(root, assets)).toHaveLength(1);
  });
  it('fails when the assets dir is absent', () => {
    touch(join(root, 'packages/a/src/foo.woff2'));
    expect(findMissingFonts(root, join(root, 'nope'))).toHaveLength(1);
  });
});
