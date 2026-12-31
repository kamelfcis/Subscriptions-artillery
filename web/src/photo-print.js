/**
 * Print-time photograph pipeline for IDP SMART-50 cards.
 * Converts the stored original to sRGB, resizes once to the 300 DPI slot,
 * enhances pixels (not CSS), and exports a lossless PNG. Never writes SQL.
 */

import defaultTemplate from './card-template.json';

/** CR80 width in inches (print-agent paper size 337 hundredths). */
export const CR80_WIDTH_IN = 3.37;
export const CARD_LAYOUT_WIDTH = 1012;
export const PRINT_DPI = 300;

export const MAIN_PHOTO_INNER = defaultTemplate.photo.inner;
export const DEPENDENT_PRIMARY_PHOTO_INNER = defaultTemplate.photoPrimary.inner;

export const HIGHLIGHT_LUMA_MAX = 250;
export const SKIN_HUE_MIN = 15;
export const SKIN_HUE_MAX = 50;
/** Fraction of the saturation boost applied inside the skin-hue band. */
export const SKIN_SAT_BOOST_FRACTION = 0.4;
/** Hard cap on the skin-band saturation multiplier when boosting. */
export const SKIN_SAT_MAX = 1.08;
export const AUTO_TAIL_CLIP = 0.01;

export const PHOTO_PRESET_STORAGE_KEY = 'idp-smart50-photo-preset';

/** Operator default for IDP SMART-50 dye-sub (YMC) faces. Percent units except gamma. */
export const IDP_SMART50_PHOTO_PRESET = Object.freeze({
  brightness: 95,
  contrast: 125,
  saturation: 115,
  gamma: 1.0,
  sharpness: 20,
});

/** True identity: no tone, chroma, gamma, or sharpening change. */
export const IDENTITY_PHOTO_ADJUSTMENTS = Object.freeze({
  brightness: 100,
  contrast: 100,
  saturation: 100,
  gamma: 1.0,
  sharpness: 0,
});

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

export function rgbLuma(r, g, b) {
  return LUMA_R * r + LUMA_G * g + LUMA_B * b;
}

export function rgbHue(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  if (d < 1e-6) return 0;
  let h;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return h;
}

export function layoutToPrintPx(layoutPx) {
  return Math.round((Number(layoutPx) / CARD_LAYOUT_WIDTH) * CR80_WIDTH_IN * PRINT_DPI);
}

export function slotPrintSize(slot) {
  const inner = slot?.inner || slot || MAIN_PHOTO_INNER;
  const w = inner.w ?? inner.width;
  const h = inner.h ?? inner.height;
  return { width: layoutToPrintPx(w), height: layoutToPrintPx(h) };
}

/** Cover-fit destination rect, matching CardPrinter paintPhotoBox crop. */
export function coverFitRect(srcW, srcH, destW, destH) {
  const scale = Math.max(destW / srcW, destH / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  return {
    x: (destW - w) / 2,
    y: (destH - h) / 2,
    w,
    h,
  };
}

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function clampByte(value) {
  return clamp(value, 0, 255);
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizePhotoAdjustments(input = {}) {
  return {
    brightness: clamp(finiteOr(input.brightness, IDP_SMART50_PHOTO_PRESET.brightness), 0, 200),
    contrast: clamp(finiteOr(input.contrast, IDP_SMART50_PHOTO_PRESET.contrast), 0, 200),
    saturation: clamp(finiteOr(input.saturation, IDP_SMART50_PHOTO_PRESET.saturation), 0, 200),
    gamma: clamp(finiteOr(input.gamma, IDP_SMART50_PHOTO_PRESET.gamma), 0.1, 3),
    sharpness: clamp(finiteOr(input.sharpness, IDP_SMART50_PHOTO_PRESET.sharpness), 0, 100),
  };
}

export function isIdentityAdjustments(adjustments) {
  const a = normalizePhotoAdjustments(adjustments);
  return (
    a.brightness === 100 &&
    a.contrast === 100 &&
    a.saturation === 100 &&
    a.gamma === 1 &&
    a.sharpness === 0
  );
}

function storage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function loadPhotoPreset() {
  try {
    const raw = storage()?.getItem(PHOTO_PRESET_STORAGE_KEY);
    if (!raw) return { ...IDP_SMART50_PHOTO_PRESET };
    return normalizePhotoAdjustments(JSON.parse(raw));
  } catch {
    return { ...IDP_SMART50_PHOTO_PRESET };
  }
}

export function savePhotoPreset(adjustments) {
  const next = normalizePhotoAdjustments(adjustments);
  try {
    storage()?.setItem(PHOTO_PRESET_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota / private mode */
  }
  return next;
}

/** Reset restores the IDP SMART-50 preset. */
export function resetPhotoPreset() {
  return savePhotoPreset({ ...IDP_SMART50_PHOTO_PRESET });
}

/** True-identity reset: brightness/contrast/saturation 100%, gamma 1.0, sharpness 0. */
export function resetIdentityPhotoPreset() {
  return savePhotoPreset({ ...IDENTITY_PHOTO_ADJUSTMENTS });
}

export function identityPhotoPreset() {
  return { ...IDENTITY_PHOTO_ADJUSTMENTS };
}

function skinSaturationMultiplier(satPercent, hue, chromatic) {
  const sat = satPercent / 100;
  if (!chromatic || hue < SKIN_HUE_MIN || hue > SKIN_HUE_MAX) return sat;
  if (sat <= 1) return sat;
  return Math.min(1 + (sat - 1) * SKIN_SAT_BOOST_FRACTION, SKIN_SAT_MAX);
}

function applyToneAndChroma(data, adjustments) {
  const brightness = adjustments.brightness / 100;
  const contrast = adjustments.contrast / 100;
  const invGamma = 1 / adjustments.gamma;
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i] / 255;
    let g = data[i + 1] / 255;
    let b = data[i + 2] / 255;

    r = r ** invGamma;
    g = g ** invGamma;
    b = b ** invGamma;

    r *= brightness;
    g *= brightness;
    b *= brightness;

    r = (r - 0.5) * contrast + 0.5;
    g = (g - 0.5) * contrast + 0.5;
    b = (b - 0.5) * contrast + 0.5;

    r = clamp(r, 0, 1) * 255;
    g = clamp(g, 0, 1) * 255;
    b = clamp(b, 0, 1) * 255;

    const hue = rgbHue(r, g, b);
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const satMul = skinSaturationMultiplier(adjustments.saturation, hue, max - min > 1);
    const y = rgbLuma(r, g, b);
    data[i] = clampByte(y + (r - y) * satMul);
    data[i + 1] = clampByte(y + (g - y) * satMul);
    data[i + 2] = clampByte(y + (b - y) * satMul);
  }
}

function blurRgb(src, width, height) {
  const out = new Float32Array(width * height * 3);
  const kernel = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let wsum = 0;
      let k = 0;
      for (let ky = -1; ky <= 1; ky++) {
        const yy = clamp(y + ky, 0, height - 1);
        for (let kx = -1; kx <= 1; kx++) {
          const xx = clamp(x + kx, 0, width - 1);
          const w = kernel[k++];
          const p = (yy * width + xx) * 4;
          r += src[p] * w;
          g += src[p + 1] * w;
          b += src[p + 2] * w;
          wsum += w;
        }
      }
      const o = (y * width + x) * 3;
      out[o] = r / wsum;
      out[o + 1] = g / wsum;
      out[o + 2] = b / wsum;
    }
  }
  return out;
}

function applyUnsharp(data, width, height, sharpnessPercent) {
  const amount = sharpnessPercent / 100;
  if (amount <= 0) return;
  const blurred = blurRgb(data, width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const o = (y * width + x) * 3;
      data[p] = clampByte(data[p] + amount * (data[p] - blurred[o]));
      data[p + 1] = clampByte(data[p + 1] + amount * (data[p + 1] - blurred[o + 1]));
      data[p + 2] = clampByte(data[p + 2] + amount * (data[p + 2] - blurred[o + 2]));
    }
  }
}

function applyHighlightGuard(data, original) {
  for (let i = 0; i < data.length; i += 4) {
    const srcL = rgbLuma(original[i], original[i + 1], original[i + 2]);
    let r = data[i];
    let g = data[i + 1];
    let b = data[i + 2];
    const outL = rgbLuma(r, g, b);
    if (outL > HIGHLIGHT_LUMA_MAX && outL > srcL) {
      const cap = srcL > HIGHLIGHT_LUMA_MAX ? srcL : HIGHLIGHT_LUMA_MAX;
      const scale = cap / outL;
      r *= scale;
      g *= scale;
      b *= scale;
      data[i] = clampByte(r);
      data[i + 1] = clampByte(g);
      data[i + 2] = clampByte(b);
    }
  }
}

export function applyPercentileStretch(imageData, clip = AUTO_TAIL_CLIP) {
  const { data, width, height } = imageData;
  const n = width * height;
  if (!n) return imageData;
  const hist = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    const y = Math.round(rgbLuma(data[i], data[i + 1], data[i + 2]));
    hist[clamp(y, 0, 255)] += 1;
  }
  const clipCount = Math.max(1, Math.floor(n * clip));
  let lo = 0;
  let hi = 255;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= clipCount) {
      lo = i;
      break;
    }
  }
  acc = 0;
  for (let i = 255; i >= 0; i--) {
    acc += hist[i];
    if (acc >= clipCount) {
      hi = i;
      break;
    }
  }
  if (hi <= lo) return imageData;
  const scale = 255 / (hi - lo);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = clampByte((data[i] - lo) * scale);
    data[i + 1] = clampByte((data[i + 1] - lo) * scale);
    data[i + 2] = clampByte((data[i + 2] - lo) * scale);
  }
  return imageData;
}

/**
 * Pixel adjustments on ImageData-like { data, width, height }.
 * Order: gamma, brightness, midpoint contrast, saturation (skin-hue milder),
 * unsharp-mask sharpness, then highlight guard.
 */
export function applyPhotoAdjustments(imageData, adjustmentsIn, highlightReference) {
  const adjustments = normalizePhotoAdjustments(adjustmentsIn);
  const { data, width, height } = imageData;
  const original = highlightReference || new Uint8ClampedArray(data);
  if (!isIdentityAdjustments(adjustments)) {
    applyToneAndChroma(data, adjustments);
    applyUnsharp(data, width, height, adjustments.sharpness);
  }
  applyHighlightGuard(data, original);
  return imageData;
}

/** Percentile stretch (clip ~1% tails), then the IDP preset on top. */
export function applyAutoPhotoEnhance(imageData) {
  const beforeStretch = new Uint8ClampedArray(imageData.data);
  applyPercentileStretch(imageData, AUTO_TAIL_CLIP);
  applyPhotoAdjustments(imageData, IDP_SMART50_PHOTO_PRESET, beforeStretch);
  return imageData;
}

export function createSrgbCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', {
    colorSpace: 'srgb',
    willReadFrequently: true,
  });
  if (!ctx) throw new Error('sRGB 2d canvas unavailable');
  return { canvas, ctx };
}

async function sourceToBlob(source) {
  if (typeof Blob !== 'undefined' && source instanceof Blob) return source;
  if (source instanceof ArrayBuffer) return new Blob([source]);
  if (ArrayBuffer.isView(source)) {
    return new Blob([new Uint8Array(source.buffer, source.byteOffset, source.byteLength)]);
  }
  if (typeof source === 'string') {
    const res = await fetch(source, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('photo fetch failed');
    return res.blob();
  }
  throw new Error('unsupported photo source');
}

export async function decodeOriginalBitmap(source) {
  if (source && typeof source.width === 'number' && typeof source.height === 'number' && typeof source.close === 'function') {
    return source;
  }
  const blob = await sourceToBlob(source);
  const createBitmap = globalThis.createImageBitmap;
  if (typeof createBitmap !== 'function') {
    throw new Error('createImageBitmap unavailable');
  }
  return createBitmap(blob, { colorSpaceConversion: 'none' });
}

export function drawCoverToSlot(ctx, bitmap, destW, destH) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, destW, destH);
  const rect = coverFitRect(bitmap.width, bitmap.height, destW, destH);
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, rect.x, rect.y, rect.w, rect.h);
  return rect;
}

export function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('canvas.toBlob unavailable'));
      return;
    }
    canvas.toBlob((blob) => {
      if (!blob) reject(new Error('PNG export failed'));
      else resolve(blob);
    }, 'image/png');
  });
}

/**
 * Decode the original, convert to sRGB, resize once to the 300 DPI slot,
 * enhance pixels, and export a lossless PNG blob.
 *
 * options.slot: layout photo box or inner { w, h }
 * options.adjustments: defaults to the saved preset
 * options.auto: percentile stretch then IDP preset
 */
export async function preparePhotoForPrint(source, options = {}) {
  const size = slotPrintSize(options.slot || MAIN_PHOTO_INNER);
  const adjustments = options.auto
    ? { ...IDP_SMART50_PHOTO_PRESET }
    : normalizePhotoAdjustments(options.adjustments ?? loadPhotoPreset());

  const bitmap = await decodeOriginalBitmap(source);
  const owned = bitmap !== source;
  try {
    const { canvas, ctx } = createSrgbCanvas(size.width, size.height);
    drawCoverToSlot(ctx, bitmap, size.width, size.height);

    if (options.auto || !isIdentityAdjustments(adjustments)) {
      const imageData = ctx.getImageData(0, 0, size.width, size.height);
      if (options.auto) applyAutoPhotoEnhance(imageData);
      else applyPhotoAdjustments(imageData, adjustments);
      ctx.putImageData(imageData, 0, 0);
    }

    const blob = await canvasToPngBlob(canvas);
    return {
      blob,
      width: size.width,
      height: size.height,
      adjustments,
      canvas,
    };
  } finally {
    if (owned && typeof bitmap.close === 'function') bitmap.close();
  }
}
