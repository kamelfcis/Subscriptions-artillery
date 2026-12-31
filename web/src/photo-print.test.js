import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_TAIL_CLIP,
  CARD_LAYOUT_WIDTH,
  CR80_WIDTH_IN,
  DEPENDENT_PRIMARY_PHOTO_INNER,
  HIGHLIGHT_LUMA_MAX,
  IDENTITY_PHOTO_ADJUSTMENTS,
  IDP_SMART50_PHOTO_PRESET,
  MAIN_PHOTO_INNER,
  PHOTO_PRESET_STORAGE_KEY,
  PRINT_DPI,
  SKIN_HUE_MAX,
  SKIN_HUE_MIN,
  applyAutoPhotoEnhance,
  applyPhotoAdjustments,
  canvasToPngBlob,
  coverFitRect,
  createSrgbCanvas,
  decodeOriginalBitmap,
  identityPhotoPreset,
  isIdentityAdjustments,
  loadPhotoPreset,
  preparePhotoForPrint,
  resetIdentityPhotoPreset,
  resetPhotoPreset,
  rgbHue,
  rgbLuma,
  savePhotoPreset,
  slotPrintSize,
} from './photo-print.js';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const engineSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'photo-print.js'), 'utf8');

const blobBitmaps = new WeakMap();
const contextOptions = [];
const toBlobTypes = [];
const toDataUrlCalls = [];

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from(PNG_MAGIC),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeImageData(width, height, data) {
  return {
    width,
    height,
    data: data || new Uint8ClampedArray(width * height * 4),
    colorSpace: 'srgb',
  };
}

function fillRgba(width, height, rgba) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgba[0];
    data[i + 1] = rgba[1];
    data[i + 2] = rgba[2];
    data[i + 3] = rgba[3] ?? 255;
  }
  return data;
}

function makeBitmap(width, height, rgba = [180, 120, 90, 255]) {
  return {
    width,
    height,
    data: fillRgba(width, height, rgba),
    close() {},
  };
}

function bitmapBlob(bitmap) {
  const blob = new Blob([new Uint8Array([0])], { type: 'application/octet-stream' });
  blobBitmaps.set(blob, bitmap);
  return blob;
}

function installCanvasPolyfill() {
  if (typeof globalThis.ImageData !== 'function') {
    globalThis.ImageData = class ImageData {
      constructor(dataOrWidth, widthOrHeight, maybeHeight) {
        if (typeof dataOrWidth === 'number') {
          this.width = dataOrWidth;
          this.height = widthOrHeight;
          this.data = new Uint8ClampedArray(this.width * this.height * 4);
        } else {
          this.data = dataOrWidth;
          this.width = widthOrHeight;
          this.height = maybeHeight ?? dataOrWidth.length / 4 / widthOrHeight;
        }
        this.colorSpace = 'srgb';
      }
    };
  }

  HTMLCanvasElement.prototype.getContext = function getContext(type, options) {
    if (type !== '2d') return null;
    contextOptions.push(options || {});
    if (this._ctx2d) return this._ctx2d;
    const canvas = this;
    if (!canvas._pixels) {
      canvas._pixels = makeImageData(canvas.width || 0, canvas.height || 0);
    }
    const ctx = {
      canvas,
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      fillStyle: '#000000',
      fillRect(x, y, w, h) {
        const pixels = canvas._pixels;
        const color = this.fillStyle === '#ffffff' || this.fillStyle === '#fff' ? [255, 255, 255, 255] : [0, 0, 0, 255];
        const x0 = Math.max(0, Math.floor(x));
        const y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(pixels.width, Math.ceil(x + w));
        const y1 = Math.min(pixels.height, Math.ceil(y + h));
        for (let py = y0; py < y1; py++) {
          for (let px = x0; px < x1; px++) {
            const i = (py * pixels.width + px) * 4;
            pixels.data[i] = color[0];
            pixels.data[i + 1] = color[1];
            pixels.data[i + 2] = color[2];
            pixels.data[i + 3] = color[3];
          }
        }
      },
      drawImage(image, dx, dy, dw, dh) {
        const srcW = image.width;
        const srcH = image.height;
        const src = image.data || image._pixels?.data;
        if (!src) return;
        const dest = canvas._pixels;
        const destW = dw ?? srcW;
        const destH = dh ?? srcH;
        for (let y = 0; y < dest.height; y++) {
          for (let x = 0; x < dest.width; x++) {
            const u = (x - dx) / destW;
            const v = (y - dy) / destH;
            if (u < 0 || v < 0 || u >= 1 || v >= 1) continue;
            const sx = Math.min(srcW - 1, Math.floor(u * srcW));
            const sy = Math.min(srcH - 1, Math.floor(v * srcH));
            const si = (sy * srcW + sx) * 4;
            const di = (y * dest.width + x) * 4;
            dest.data[di] = src[si];
            dest.data[di + 1] = src[si + 1];
            dest.data[di + 2] = src[si + 2];
            dest.data[di + 3] = src[si + 3];
          }
        }
      },
      getImageData(x, y, w, h) {
        const src = canvas._pixels;
        const out = makeImageData(w, h);
        for (let row = 0; row < h; row++) {
          const srcOff = ((y + row) * src.width + x) * 4;
          out.data.set(src.data.subarray(srcOff, srcOff + w * 4), row * w * 4);
        }
        return out;
      },
      putImageData(imageData, x, y) {
        const dest = canvas._pixels;
        for (let row = 0; row < imageData.height; row++) {
          const destOff = ((y + row) * dest.width + x) * 4;
          dest.data.set(imageData.data.subarray(row * imageData.width * 4, (row + 1) * imageData.width * 4), destOff);
        }
      },
    };
    this._ctx2d = ctx;
    return ctx;
  };

  const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
  const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height');
  Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
    configurable: true,
    get() {
      return this._width ?? descriptor?.get?.call(this) ?? 0;
    },
    set(value) {
      this._width = Number(value) || 0;
      this._pixels = makeImageData(this._width, this._height || 0);
      this._ctx2d = null;
    },
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'height', {
    configurable: true,
    get() {
      return this._height ?? heightDescriptor?.get?.call(this) ?? 0;
    },
    set(value) {
      this._height = Number(value) || 0;
      this._pixels = makeImageData(this._width || 0, this._height);
      this._ctx2d = null;
    },
  });

  HTMLCanvasElement.prototype.toBlob = function toBlob(callback, type) {
    toBlobTypes.push(type);
    const pixels = this._pixels || makeImageData(this.width, this.height);
    const png = encodePng(this.width, this.height, pixels.data);
    callback(new Blob([png], { type: type || 'image/png' }));
  };

  HTMLCanvasElement.prototype.toDataURL = function toDataURL(type) {
    toDataUrlCalls.push(type);
    return `data:${type || 'image/png'};base64,`;
  };

  globalThis.createImageBitmap = vi.fn(async (source, options) => {
    createImageBitmap.options = options;
    if (source && blobBitmaps.has(source)) return blobBitmaps.get(source);
    throw new Error('createImageBitmap test source missing');
  });
}

function solidImage(width, height, rgba) {
  return makeImageData(width, height, fillRgba(width, height, rgba));
}

function chroma(r, g, b) {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

async function blobBytes(blob) {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  const buffer = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

beforeEach(() => {
  contextOptions.length = 0;
  toBlobTypes.length = 0;
  toDataUrlCalls.length = 0;
  localStorage.clear();
  installCanvasPolyfill();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IDP SMART-50 photo preset', () => {
  it('ships the SMART-50 preset numbers', () => {
    expect(IDP_SMART50_PHOTO_PRESET).toEqual({
      brightness: 95,
      contrast: 125,
      saturation: 115,
      gamma: 1.0,
      sharpness: 20,
    });
    expect(IDENTITY_PHOTO_ADJUSTMENTS).toEqual({
      brightness: 100,
      contrast: 100,
      saturation: 100,
      gamma: 1.0,
      sharpness: 0,
    });
  });

  it('stores the preset in localStorage and reset restores it', () => {
    savePhotoPreset({ brightness: 80, contrast: 110, saturation: 90, gamma: 1.2, sharpness: 10 });
    expect(JSON.parse(localStorage.getItem(PHOTO_PRESET_STORAGE_KEY)).brightness).toBe(80);
    expect(loadPhotoPreset().contrast).toBe(110);
    expect(resetPhotoPreset()).toEqual({ ...IDP_SMART50_PHOTO_PRESET });
    expect(loadPhotoPreset()).toEqual({ ...IDP_SMART50_PHOTO_PRESET });
  });

  it('identity reset restores 100% / 1.0 / 0', () => {
    savePhotoPreset(IDP_SMART50_PHOTO_PRESET);
    expect(resetIdentityPhotoPreset()).toEqual({ ...IDENTITY_PHOTO_ADJUSTMENTS });
    expect(identityPhotoPreset()).toEqual({ ...IDENTITY_PHOTO_ADJUSTMENTS });
    expect(isIdentityAdjustments(loadPhotoPreset())).toBe(true);
  });
});

describe('slot geometry', () => {
  it('maps main and dependent inner slots to 300 DPI print pixels', () => {
    expect(Math.round((196 / CARD_LAYOUT_WIDTH) * CR80_WIDTH_IN * PRINT_DPI)).toBe(196);
    expect(slotPrintSize(MAIN_PHOTO_INNER)).toEqual({ width: 196, height: 244 });
    expect(slotPrintSize(DEPENDENT_PRIMARY_PHOTO_INNER)).toEqual({ width: 132, height: 166 });
  });

  it('cover-fits with the same centered crop as the card painter', () => {
    const rect = coverFitRect(400, 400, 196, 244);
    expect(rect.h).toBeCloseTo(244);
    expect(rect.w).toBeCloseTo(244);
    expect(rect.x).toBeCloseTo((196 - 244) / 2);
    expect(rect.y).toBeCloseTo(0);
  });
});

describe('sRGB canvas and PNG export', () => {
  it('decodes with colorSpaceConversion none and draws to an sRGB canvas', async () => {
    const blob = bitmapBlob(makeBitmap(40, 50, [120, 80, 60, 255]));
    const result = await preparePhotoForPrint(blob, {
      slot: MAIN_PHOTO_INNER,
      adjustments: IDENTITY_PHOTO_ADJUSTMENTS,
    });
    expect(globalThis.createImageBitmap).toHaveBeenCalledWith(blob, { colorSpaceConversion: 'none' });
    expect(contextOptions.some((opts) => opts.colorSpace === 'srgb')).toBe(true);
    expect(result.width).toBe(196);
    expect(result.height).toBe(244);
    const { canvas, ctx } = createSrgbCanvas(8, 8);
    expect(canvas.width).toBe(8);
    expect(ctx).toBeTruthy();
    expect(contextOptions.at(-1).colorSpace).toBe('srgb');
  });

  it('exports a PNG blob with magic bytes via toBlob image/png', async () => {
    const blob = bitmapBlob(makeBitmap(32, 40, [90, 70, 50, 255]));
    const result = await preparePhotoForPrint(blob, {
      slot: DEPENDENT_PRIMARY_PHOTO_INNER,
      adjustments: IDP_SMART50_PHOTO_PRESET,
    });
    expect(result.width).toBe(132);
    expect(result.height).toBe(166);
    expect(toBlobTypes).toContain('image/png');
    expect(result.blob.type).toBe('image/png');
    const bytes = await blobBytes(result.blob);
    expect([...bytes.slice(0, 8)]).toEqual(PNG_MAGIC);
  });

  it('never uses JPEG toDataURL for export', async () => {
    const blob = bitmapBlob(makeBitmap(16, 20, [100, 80, 70, 255]));
    await preparePhotoForPrint(blob, { slot: MAIN_PHOTO_INNER, adjustments: IDENTITY_PHOTO_ADJUSTMENTS });
    expect(toDataUrlCalls).toEqual([]);
    expect(engineSource).not.toMatch(/toDataURL/);
    expect(engineSource).not.toMatch(/image\/jpeg/);
    expect(engineSource).toMatch(/toBlob\([\s\S]*image\/png/);
    const { canvas } = createSrgbCanvas(4, 4);
    const png = await canvasToPngBlob(canvas);
    expect(png.type).toBe('image/png');
    expect(toDataUrlCalls).toEqual([]);
  });
});

describe('pixel adjustments', () => {
  it('does not push highlight luma above ~250', () => {
    const image = solidImage(4, 4, [240, 240, 240, 255]);
    applyPhotoAdjustments(image, {
      brightness: 100,
      contrast: 125,
      saturation: 100,
      gamma: 1,
      sharpness: 0,
    });
    for (let i = 0; i < image.data.length; i += 4) {
      expect(rgbLuma(image.data[i], image.data[i + 1], image.data[i + 2])).toBeLessThanOrEqual(HIGHLIGHT_LUMA_MAX + 0.01);
    }
  });

  it('identity adjustments leave pixels unchanged', () => {
    const image = solidImage(3, 3, [64, 128, 192, 255]);
    const before = Uint8ClampedArray.from(image.data);
    applyPhotoAdjustments(image, IDENTITY_PHOTO_ADJUSTMENTS);
    expect([...image.data]).toEqual([...before]);
  });

  it('caps saturation boost inside the skin-hue band', () => {
    const skin = [198, 134, 96, 255];
    const green = [96, 198, 134, 255];
    expect(rgbHue(skin[0], skin[1], skin[2])).toBeGreaterThanOrEqual(SKIN_HUE_MIN);
    expect(rgbHue(skin[0], skin[1], skin[2])).toBeLessThanOrEqual(SKIN_HUE_MAX);
    expect(rgbHue(green[0], green[1], green[2])).toBeGreaterThan(SKIN_HUE_MAX);

    const skinImage = solidImage(5, 5, skin);
    const greenImage = solidImage(5, 5, green);
    const satOnly = { brightness: 100, contrast: 100, saturation: 115, gamma: 1, sharpness: 0 };
    applyPhotoAdjustments(skinImage, satOnly);
    applyPhotoAdjustments(greenImage, satOnly);

    const skinBefore = chroma(skin[0], skin[1], skin[2]);
    const greenBefore = chroma(green[0], green[1], green[2]);
    const skinAfter = chroma(skinImage.data[0], skinImage.data[1], skinImage.data[2]);
    const greenAfter = chroma(greenImage.data[0], greenImage.data[1], greenImage.data[2]);
    const skinGain = skinAfter / skinBefore;
    const greenGain = greenAfter / greenBefore;
    expect(greenGain).toBeGreaterThan(skinGain);
    expect(skinGain).toBeLessThan(1.1);
    expect(greenGain).toBeGreaterThan(1.1);
  });

  it('applies the full saturation reduction on skin hues', () => {
    const skin = [198, 134, 96, 255];
    const image = solidImage(3, 3, skin);
    applyPhotoAdjustments(image, {
      brightness: 100,
      contrast: 100,
      saturation: 0,
      gamma: 1,
      sharpness: 0,
    });
    expect(chroma(image.data[0], image.data[1], image.data[2])).toBeLessThanOrEqual(1);
  });

  it('auto enhancement does not raise pre-stretch luma above ~250', () => {
    const image = solidImage(8, 8, [200, 200, 200, 255]);
    for (let i = 0; i < image.data.length; i += 4) {
      const band = i < image.data.length / 3 ? 100 : i < (2 * image.data.length) / 3 ? 150 : 200;
      image.data[i] = band;
      image.data[i + 1] = band;
      image.data[i + 2] = band;
    }
    applyAutoPhotoEnhance(image);
    for (let i = 0; i < image.data.length; i += 4) {
      expect(rgbLuma(image.data[i], image.data[i + 1], image.data[i + 2])).toBeLessThanOrEqual(HIGHLIGHT_LUMA_MAX + 0.01);
    }
  });

  it('auto clip constant is about 1 percent', () => {
    expect(AUTO_TAIL_CLIP).toBe(0.01);
  });
});

describe('source decoding', () => {
  it('keeps the byte range of an ArrayBuffer view', async () => {
    let captured;
    globalThis.createImageBitmap = vi.fn(async (blob) => {
      captured = await blobBytes(blob);
      return makeBitmap(2, 2);
    });
    const view = new Uint8Array([9, 1, 2, 3, 8]).subarray(1, 4);
    await decodeOriginalBitmap(view);
    expect([...captured]).toEqual([1, 2, 3]);
  });

  it('closes an owned bitmap if canvas setup fails', async () => {
    const bitmap = makeBitmap(4, 4);
    let closed = 0;
    bitmap.close = () => {
      closed += 1;
    };
    globalThis.createImageBitmap = vi.fn(async () => bitmap);
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = () => null;
    await expect(preparePhotoForPrint(bitmapBlob(bitmap), { adjustments: IDENTITY_PHOTO_ADJUSTMENTS })).rejects.toThrow(
      /sRGB 2d canvas unavailable/,
    );
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    expect(closed).toBe(1);
  });
});
