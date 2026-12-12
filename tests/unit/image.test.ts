import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  colorDistance,
  cropPadding,
  makePlaceholder,
  nearestAspectRatio,
  paletteDrift,
  prepareReference,
  probeImage,
  samplePalette,
  sniffImageFormat,
} from '../../scripts/lib/image.ts';

async function solidPng(width: number, height: number, background = '#101418'): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();
}

test('magic bytes identify png, jpeg and webp without trusting metadata', async () => {
  const png = await solidPng(8, 8);
  assert.equal(sniffImageFormat(png).format, 'png');
  const jpeg = await sharp(png).jpeg().toBuffer();
  assert.equal(sniffImageFormat(jpeg).format, 'jpeg');
  const webp = await sharp(png).webp().toBuffer();
  assert.equal(sniffImageFormat(webp).format, 'webp');
  assert.equal(sniffImageFormat(Buffer.from('not-an-image')).format, 'unknown');
});

test('nearestAspectRatio maps real viewports to supported presets', () => {
  assert.equal(nearestAspectRatio(1440, 810), '16:9');
  assert.equal(nearestAspectRatio(393, 852), '9:16');
  assert.equal(nearestAspectRatio(768, 1024), '3:4');
  assert.equal(nearestAspectRatio(1000, 1000), '1:1');
});

test('prepareReference pads instead of distorting and caps the long edge', async () => {
  const source = await solidPng(393, 852);
  const prepared = await prepareReference(source, { aspectRatio: '9:16', maxEdge: 1024 });
  assert.equal(prepared.info.format, 'webp');
  assert.ok(Math.abs(prepared.info.width / prepared.info.height - 9 / 16) < 0.01);
  assert.ok(Math.max(prepared.info.width, prepared.info.height) <= 1024);
  assert.ok(prepared.dataUrl.startsWith('data:image/webp;base64,'));
  assert.ok(prepared.padding.left > 0 || prepared.padding.right > 0, 'a 393x852 source needs horizontal padding for 9:16');
});

test('prepareReference crops when asked and equals the target ratio', async () => {
  const source = await solidPng(1000, 500);
  const prepared = await prepareReference(source, { aspectRatio: '1:1', fit: 'crop', maxEdge: 512 });
  assert.ok(Math.abs(prepared.info.width / prepared.info.height - 1) < 0.02);
  assert.equal(prepared.padding.left, 0);
});

test('cropPadding reverses the padding fractions', async () => {
  const padded = await solidPng(800, 1400);
  const cropped = await cropPadding(padded, { left: 0.1, right: 0.1, top: 0, bottom: 0 });
  const info = await probeImage(cropped);
  assert.ok(info.width < 800);
  assert.equal(info.height, 1400);
});

test('placeholder is a real png with the requested dimensions', async () => {
  const buffer = await makePlaceholder({
    width: 720,
    height: 405,
    screenName: 'Visão geral',
    variant: 'B',
    index: 1,
    total: 6,
  });
  assert.equal(sniffImageFormat(buffer).format, 'png');
  const info = await probeImage(buffer);
  assert.equal(info.width, 720);
  assert.equal(info.height, 405);
});

test('palette sampling returns hex colors and drift finds the nearest', async () => {
  const buffer = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#FF0000' } }).png().toBuffer();
  const palette = await samplePalette(buffer, 4);
  assert.ok(palette.length > 0);
  for (const entry of palette) assert.match(entry, /^#[0-9A-F]{6}$/);
  assert.ok(palette.includes('#FF0000'), `expected pure red, got ${palette.join(', ')}`);
  const drift = paletteDrift(['#FF0000', '#00FF00'], palette, 80);
  assert.equal(drift.length, 2);
  assert.equal(drift[0]?.withinTolerance, true);
  assert.equal(drift[1]?.withinTolerance, false);
  assert.ok(colorDistance('#000000', '#FFFFFF') > colorDistance('#000000', '#111111'));
});
