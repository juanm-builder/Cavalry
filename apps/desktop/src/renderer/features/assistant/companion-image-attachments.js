export const COMPANION_IMAGE_ATTACHMENT_EXTENSIONS = Object.freeze([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif'
]);
export const COMPANION_IMAGE_ATTACHMENT_MIME_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif'
]);
export const COMPANION_IMAGE_ATTACHMENT_ACCEPT = COMPANION_IMAGE_ATTACHMENT_EXTENSIONS.concat(
  COMPANION_IMAGE_ATTACHMENT_MIME_TYPES
).join(',');
export const COMPANION_IMAGE_ATTACHMENT_SUPPORTED_TYPES = 'PNG, JPEG, WebP, or a non-animated GIF';
export const COMPANION_IMAGE_ATTACHMENT_MAX_COUNT = 50;
export const COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_BYTES = 20 * 1024 * 1024;
// The desktop host accepts 32 MiB of JSON, including base64 expansion and context.
export const COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES = 16 * 1024 * 1024;
// A 48 MP phone photo fits. Reject larger rasters before asking WebKit to decode them.
export const COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_PIXELS = 50_000_000;
const MAX_SOURCE_EDGE = 16_384;
const MAX_HEADER_BYTES = 1024 * 1024;
const MAX_FALLBACK_PIXELS = 16_000_000;
const MAX_FALLBACK_BYTES = 8 * 1024 * 1024;
const MAX_PREVIEW_PIXELS = 32 * 1024 * 1024;
const MAX_SINGLE_OUTPUT_BYTES = 5 * 1024 * 1024;
const IMAGE_STEP_TIMEOUT_MS = 15_000;
export const COMPANION_IMAGE_ATTACHMENT_MAX_EDGE = 1536;
export const COMPANION_IMAGE_ATTACHMENT_OUTPUT_MIME_TYPE = 'image/jpeg';
export const COMPANION_IMAGE_ATTACHMENT_OUTPUT_QUALITY = 0.86;

const MIME_TYPE_BY_EXTENSION = Object.freeze({
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp'
});

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asText(value) {
  return String(value == null ? '' : value).trim();
}

function positiveInteger(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 1 ? Math.floor(numeric) : fallback;
}

function boundedPositiveInteger(value, maximum) {
  return Math.min(maximum, positiveInteger(value, maximum));
}

function boundedQuality(value) {
  const quality = Number(value);
  return Number.isFinite(quality) && quality > 0
    ? Math.min(1, quality)
    : COMPANION_IMAGE_ATTACHMENT_OUTPUT_QUALITY;
}

function getExtension(value) {
  const match = /\.([a-z0-9]+)$/i.exec(asText(value));
  return match ? `.${match[1].toLowerCase()}` : '';
}

function filenameForMimeType(mimeType, index) {
  const extension =
    mimeType === 'image/jpeg'
      ? '.jpg'
      : Object.keys(MIME_TYPE_BY_EXTENSION).find(
          (candidate) => MIME_TYPE_BY_EXTENSION[candidate] === mimeType
        ) || '.jpg';
  return `image-${index + 1}${extension}`;
}

export function cleanCompanionImageFilename(value, index = 0, mimeType = '') {
  const filename = asText(value)
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-220);
  return filename || filenameForMimeType(mimeType, index);
}

function dataUrlMimeType(value) {
  const match = /^data:([^;,\s]+)(?:;[^,]*)?,/i.exec(asText(value).slice(0, 128));
  return match ? match[1].toLowerCase() : '';
}

function declaredMimeType(input) {
  const type = asText(input.mimeType || input.type)
    .toLowerCase()
    .split(';')[0]
    .trim();
  if (type === 'image/jpg' || type === 'image/pjpeg') return 'image/jpeg';
  return type === 'application/octet-stream' || type === 'image' ? '' : type;
}

export function inferCompanionImageMimeType(input) {
  const source = asObject(input);
  const explicitType = declaredMimeType(source);
  if (explicitType) return explicitType;
  const fromDataUrl = dataUrlMimeType(
    typeof input === 'string' ? input : source.dataUrl || source.data_url
  );
  if (COMPANION_IMAGE_ATTACHMENT_MIME_TYPES.includes(fromDataUrl)) return fromDataUrl;
  return MIME_TYPE_BY_EXTENSION[getExtension(source.filename || source.name)] || explicitType;
}

export function formatCompanionImageBytes(value) {
  const bytes = Math.max(0, Math.round(Number(value) || 0));
  if (bytes >= 1024 * 1024) {
    const megabytes = bytes / (1024 * 1024);
    return `${megabytes.toFixed(megabytes >= 10 ? 0 : 1)} MB`;
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function estimateCompanionImageDataUrlBytes(value) {
  const dataUrl = asText(value);
  const commaIndex = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || commaIndex < 0) return 0;
  const metadata = dataUrl.slice(0, commaIndex).toLowerCase();
  const payload = dataUrl.slice(commaIndex + 1);
  if (!metadata.includes(';base64')) {
    try {
      return new TextEncoder().encode(decodeURIComponent(payload)).byteLength;
    } catch (_error) {
      return 0;
    }
  }
  const compact = payload.replace(/\s+/g, '');
  if (!compact) return 0;
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

function issue(code, message, input = {}, index = -1) {
  const source = asObject(input);
  return {
    code,
    message,
    ...(index >= 0 ? { index } : {}),
    ...(asText(source.filename || source.name)
      ? { filename: cleanCompanionImageFilename(source.filename || source.name, index) }
      : {})
  };
}

function inputDataUrl(input) {
  if (typeof input === 'string') return asText(input);
  const source = asObject(input);
  return asText(source.dataUrl || source.data_url);
}

export function validateCompanionImageAttachmentMeta(input, options = {}) {
  const source = asObject(input);
  const index = Math.max(0, Number(options.index) || 0);
  const mimeType = inferCompanionImageMimeType(input);
  const filename = cleanCompanionImageFilename(source.filename || source.name, index, mimeType);
  const dataUrl = inputDataUrl(input);
  const maxSourceBytes = boundedPositiveInteger(
    options.maxSourceBytes,
    COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_BYTES
  );
  // Clipboard files can be named "image" or "blob" with no extension.
  if (!COMPANION_IMAGE_ATTACHMENT_MIME_TYPES.includes(mimeType)) {
    return {
      ok: false,
      error: issue(
        'unsupported_image_type',
        `${filename} is not a supported image. Choose ${COMPANION_IMAGE_ATTACHMENT_SUPPORTED_TYPES}.`,
        { filename },
        index
      )
    };
  }
  if (dataUrl && dataUrlMimeType(dataUrl) !== mimeType) {
    return {
      ok: false,
      error: issue(
        'unsupported_image_data',
        `${filename} has an invalid image data URL. Export it as PNG or JPEG and try again.`,
        { filename },
        index
      )
    };
  }
  const declaredBytes = Number(source.size || source.byteSize || source.originalSize) || 0;
  // Bound the string before doing any whitespace removal or base64 decoding.
  const size =
    dataUrl && dataUrl.length > 128 + 4 * Math.ceil(maxSourceBytes / 3)
      ? Math.max(declaredBytes, Math.floor((dataUrl.length * 3) / 4))
      : Math.max(declaredBytes, estimateCompanionImageDataUrlBytes(dataUrl));
  if (!(size > 0)) {
    return {
      ok: false,
      error: issue(
        'empty_image',
        `${filename} is empty or could not be read. Choose a different image.`,
        { filename },
        index
      )
    };
  }
  if (size > maxSourceBytes) {
    return {
      ok: false,
      error: issue(
        'source_image_too_large',
        `${filename} is ${formatCompanionImageBytes(size)}. Each image must be ${formatCompanionImageBytes(maxSourceBytes)} or smaller.`,
        { filename },
        index
      )
    };
  }
  return { ok: true, error: null, filename, mimeType, size };
}

function bytesToBase64(bytes, dependencies = {}) {
  const encode = dependencies.btoa || globalThis.btoa;
  if (typeof encode === 'function') {
    let binary = '';
    const chunkSize = 0x8000;
    for (let index = 0; index < bytes.length; index += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return encode(binary);
  }
  const BufferConstructor = dependencies.Buffer || globalThis.Buffer;
  if (BufferConstructor) return BufferConstructor.from(bytes).toString('base64');
  throw new Error('This browser cannot encode the selected image.');
}

function base64ToBytes(value, dependencies = {}) {
  const decode = dependencies.atob || globalThis.atob;
  if (typeof decode === 'function') {
    const binary = decode(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }
  const BufferConstructor = dependencies.Buffer || globalThis.Buffer;
  if (BufferConstructor) return new Uint8Array(BufferConstructor.from(value, 'base64'));
  throw new Error('This browser cannot decode the selected image.');
}

function dataUrlToBytes(value, dependencies = {}) {
  const dataUrl = asText(value);
  const commaIndex = dataUrl.indexOf(',');
  if (!dataUrl.startsWith('data:') || commaIndex < 0) {
    throw new Error('The image data URL is invalid.');
  }
  const metadata = dataUrl.slice(0, commaIndex).toLowerCase();
  const payload = dataUrl.slice(commaIndex + 1);
  if (metadata.includes(';base64')) return base64ToBytes(payload.replace(/\s+/g, ''), dependencies);
  try {
    return new TextEncoder().encode(decodeURIComponent(payload));
  } catch (_error) {
    throw new Error('The image data URL could not be decoded.');
  }
}

function bytesToDataUrl(bytes, mimeType, dependencies = {}) {
  return `data:${mimeType};base64,${bytesToBase64(bytes, dependencies)}`;
}

async function withImageTimeout(operation, cancel) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new AttachmentError(
          'image_processing_timeout',
          'took too long to open. Try a smaller image.'
        )
      );
      cancel?.();
    }, IMAGE_STEP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readCompanionImageAsDataUrl(input, options = {}) {
  const existing = inputDataUrl(input);
  if (existing) {
    if (!dataUrlMimeType(existing).startsWith('image/')) {
      throw new Error('The selected file did not contain a valid image data URL.');
    }
    return existing;
  }
  const source = asObject(input);
  const Reader = options.FileReader || globalThis.FileReader;
  if (typeof Reader === 'function') {
    const reader = new Reader();
    const read = new Promise((resolve, reject) => {
      reader.onload = () => {
        const result = asText(reader.result);
        if (result.startsWith('data:image/')) resolve(result);
        else reject(new Error('The selected file did not decode as an image.'));
      };
      reader.onerror = () => reject(new Error('The selected image could not be read.'));
      reader.onabort = () => reject(new Error('Reading the selected image was cancelled.'));
      reader.readAsDataURL(input);
    });
    return withImageTimeout(read, () => reader.abort?.());
  }
  if (typeof source.arrayBuffer === 'function') {
    const mimeType = inferCompanionImageMimeType(input);
    return bytesToDataUrl(new Uint8Array(await source.arrayBuffer()), mimeType, options);
  }
  throw new Error('This browser cannot read the selected image. Try choosing it again.');
}

function skipGifSubBlocks(bytes, startIndex) {
  let index = startIndex;
  while (index < bytes.length) {
    const blockSize = bytes[index];
    index += 1;
    if (blockSize === 0) return index;
    index += blockSize;
    if (index > bytes.length) return -1;
  }
  return -1;
}

export function getCompanionGifFrameCount(value, dependencies = {}) {
  let bytes;
  try {
    bytes = value instanceof Uint8Array ? value : dataUrlToBytes(value, dependencies);
  } catch (_error) {
    return 0;
  }
  if (bytes.length < 13) return 0;
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (!['GIF87a', 'GIF89a'].includes(signature)) return 0;
  let index = 13;
  const globalColorTableFlag = (bytes[10] & 0x80) !== 0;
  if (globalColorTableFlag) index += 3 * 2 ** ((bytes[10] & 0x07) + 1);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let frames = 0;
  while (index < bytes.length) {
    const marker = bytes[index];
    index += 1;
    if (marker === 0x3b) return frames;
    if (marker === 0x21) {
      if (index >= bytes.length) return 0;
      index += 1;
      index = skipGifSubBlocks(bytes, index);
      if (index < 0) return 0;
      continue;
    }
    if (marker !== 0x2c || index + 9 > bytes.length) return 0;
    // A GIF can advertise a tiny logical screen and a much larger frame.
    const width = view.getUint16(index + 4, true);
    const height = view.getUint16(index + 6, true);
    if (
      !width ||
      !height ||
      view.getUint16(index, true) + width > view.getUint16(6, true) ||
      view.getUint16(index + 2, true) + height > view.getUint16(8, true)
    )
      return 0;
    frames += 1;
    const localColorTableFlag = (bytes[index + 8] & 0x80) !== 0;
    const localColorTableSize = 3 * 2 ** ((bytes[index + 8] & 0x07) + 1);
    index += 9;
    if (localColorTableFlag) index += localColorTableSize;
    if (index >= bytes.length) return 0;
    index += 1;
    index = skipGifSubBlocks(bytes, index);
    if (index < 0) return 0;
  }
  return 0;
}

export function isCompanionAnimatedGif(value, dependencies = {}) {
  return getCompanionGifFrameCount(value, dependencies) > 1;
}

class AttachmentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function invalidImage() {
  return new AttachmentError(
    'invalid_image_data',
    'is damaged or does not match its file type. Export it as PNG or JPEG and try again.'
  );
}

function checkDimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    throw invalidImage();
  if (
    width > MAX_SOURCE_EDGE ||
    height > MAX_SOURCE_EDGE ||
    width * height > COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_PIXELS
  ) {
    throw new AttachmentError(
      'image_dimensions_too_large',
      'is too large to open safely. Resize it to 50 megapixels or less, with neither side longer than 16,384 pixels.'
    );
  }
  return { width, height };
}

function jpegDimensions(bytes, view) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalidImage();
  // Walk length-prefixed segments, including EXIF/ICC data, up to the first frame.
  let offset = 2;
  while (offset + 4 < bytes.length && bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) break;
      return checkDimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
    }
    offset += length;
  }
  throw invalidImage();
}

function webpDimensions(bytes, view) {
  const tag = (offset) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WEBP') throw invalidImage();
  if (
    tag(12) === 'VP8 ' &&
    bytes.length >= 30 &&
    bytes[23] === 0x9d &&
    bytes[24] === 0x01 &&
    bytes[25] === 0x2a
  ) {
    return checkDimensions(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
  }
  if (tag(12) === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const packed = view.getUint32(21, true);
    return checkDimensions(1 + (packed & 0x3fff), 1 + ((packed >>> 14) & 0x3fff));
  }
  if (tag(12) === 'VP8X' && bytes.length >= 30) {
    const size = (i) => 1 + bytes[i] + (bytes[i + 1] << 8) + (bytes[i + 2] << 16);
    return checkDimensions(size(24), size(27));
  }
  throw invalidImage();
}

function inspectImage(bytes, mimeType) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === 'image/jpeg') return jpegDimensions(bytes, view);
  if (mimeType === 'image/webp') return webpDimensions(bytes, view);
  if (
    mimeType === 'image/png' &&
    bytes.length >= 33 &&
    view.getUint32(0) === 0x89504e47 &&
    view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 &&
    view.getUint32(12) === 0x49484452
  ) {
    return checkDimensions(view.getUint32(16), view.getUint32(20));
  }
  if (mimeType === 'image/gif') {
    const frames = getCompanionGifFrameCount(bytes);
    if (!frames)
      throw new AttachmentError(
        'invalid_gif',
        'is not a valid GIF. Export it as PNG, JPEG, or WebP and try again.'
      );
    if (frames > 1)
      throw new AttachmentError(
        'animated_gif_not_supported',
        'is animated. Export one frame as PNG, JPEG, or WebP and attach it again.'
      );
    return checkDimensions(view.getUint16(6, true), view.getUint16(8, true));
  }
  throw invalidImage();
}

async function readImageSource(input, metadata, options) {
  const { mimeType, size } = metadata;
  const BlobConstructor = options.Blob || globalThis.Blob;
  let dataUrl = inputDataUrl(input);
  let blob;
  let bytes;
  // Real Files take the binary path. Read only the header, except when we must
  // count GIF frames. Never build a full-size data URL just to create a bitmap.
  if (
    !dataUrl &&
    BlobConstructor &&
    input instanceof BlobConstructor &&
    typeof input.arrayBuffer === 'function'
  ) {
    blob = input.type === mimeType ? input : input.slice(0, size, mimeType);
    const limit =
      mimeType === 'image/gif' ? size : mimeType === 'image/jpeg' ? MAX_HEADER_BYTES : 64;
    bytes = new Uint8Array(await withImageTimeout(blob.slice(0, limit).arrayBuffer()));
  } else {
    if (!dataUrl && typeof input?.arrayBuffer === 'function') {
      bytes = new Uint8Array(await withImageTimeout(input.arrayBuffer()));
    } else {
      if (!dataUrl) {
        const file =
          input.type !== mimeType && typeof input.slice === 'function'
            ? input.slice(0, size, mimeType)
            : input;
        dataUrl = await readCompanionImageAsDataUrl(file, options);
      }
      if (dataUrlMimeType(dataUrl) !== mimeType || !/^data:image\/[^,;]+;base64,/i.test(dataUrl))
        throw invalidImage();
      const checked = validateCompanionImageAttachmentMeta(dataUrl, options);
      if (!checked.ok)
        throw new AttachmentError(
          checked.error.code,
          'is empty or exceeds the image size limit. Choose a smaller image.'
        );
      try {
        bytes = dataUrlToBytes(dataUrl, options);
      } catch {
        throw invalidImage();
      }
    }
    if (
      bytes.length >
      boundedPositiveInteger(options.maxSourceBytes, COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_BYTES)
    ) {
      throw new AttachmentError(
        'source_image_too_large',
        'exceeds the image size limit. Choose a smaller image.'
      );
    }
    if (BlobConstructor) blob = new BlobConstructor([bytes], { type: mimeType });
    else if (!dataUrl) dataUrl = bytesToDataUrl(bytes, mimeType, options);
  }
  return { ...inspectImage(bytes, mimeType), blob, dataUrl, size: blob?.size || bytes.length };
}

function defaultCreateCanvas() {
  return globalThis.document?.createElement('canvas');
}

function decodeError() {
  return new AttachmentError(
    'image_decode_failed',
    'could not be opened. Export a smaller PNG or JPEG and try again.'
  );
}

async function decodeWithImage(source, ImageConstructor, options) {
  // The renderer HTML policy permits data: but not blob:. Only use the
  // data-URL fallback for smaller files, never to retry a giant bitmap.
  if (source.size > MAX_FALLBACK_BYTES || source.width * source.height > MAX_FALLBACK_PIXELS) {
    throw decodeError();
  }
  const url = source.dataUrl || (await readCompanionImageAsDataUrl(source.blob, options));
  return new Promise((resolve, reject) => {
    const image = new ImageConstructor();
    const release = () => image.removeAttribute?.('src');
    const finish = (success) => {
      clearTimeout(timer);
      image.onload = image.onerror = null;
      if (success)
        resolve({ image, width: image.naturalWidth, height: image.naturalHeight, release });
      else {
        release();
        reject(decodeError());
      }
    };
    const timer = setTimeout(() => finish(false), IMAGE_STEP_TIMEOUT_MS);
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    try {
      image.src = url;
    } catch {
      finish(false);
    }
  });
}

// A timed-out native bitmap decode cannot be cancelled. Do not start another
// bitmap until it settles, and close its abandoned result if it arrives late.
let bitmapPending = false;

async function decodeImage(source, maxEdge, options) {
  const createBitmap = options.createImageBitmap || globalThis.createImageBitmap;
  const ImageConstructor = options.Image || globalThis.Image;
  if (bitmapPending)
    throw new AttachmentError(
      'image_decoder_busy',
      'could not be opened while a previous image was still decoding. Try again shortly.'
    );
  if (typeof createBitmap === 'function' && source.blob) {
    let expired = false;
    try {
      // One edge preserves aspect ratio. Avoid upscaling the shorter axis of
      // a panorama if the decoder applies an EXIF quarter-turn before resizing.
      const longest = Math.max(source.width, source.height);
      const shortest = Math.min(source.width, source.height);
      const useHint = longest > maxEdge && longest * maxEdge <= MAX_SOURCE_EDGE * shortest;
      const resize =
        source.width >= source.height ? { resizeWidth: maxEdge } : { resizeHeight: maxEdge };
      bitmapPending = true;
      const operation = Promise.resolve()
        .then(() =>
          useHint
            ? createBitmap(source.blob, { ...resize, resizeQuality: 'high' })
            : createBitmap(source.blob)
        )
        .then((bitmap) => {
          if (expired) bitmap?.close?.();
          return bitmap;
        })
        .finally(() => {
          bitmapPending = false;
        });
      const image = await withImageTimeout(operation, () => {
        expired = true;
      });
      return { image, width: image.width, height: image.height, release: () => image.close?.() };
    } catch (error) {
      if (expired) throw error;
      if (!ImageConstructor) throw decodeError();
    }
  }
  if (ImageConstructor) return decodeWithImage(source, ImageConstructor, options);
  return null;
}

async function canvasToDataUrl(canvas, options) {
  const mimeType = COMPANION_IMAGE_ATTACHMENT_OUTPUT_MIME_TYPE;
  const quality = boundedQuality(options.quality);
  if (typeof canvas.toBlob === 'function') {
    const output = await withImageTimeout(
      new Promise((resolve) => canvas.toBlob(resolve, mimeType, quality))
    );
    if (!output?.size || output.size > MAX_SINGLE_OUTPUT_BYTES) {
      throw new AttachmentError(
        'image_processing_failed',
        'could not be exported. Try a smaller PNG or JPEG.'
      );
    }
    return readCompanionImageAsDataUrl(output, options);
  }
  return canvas.toDataURL(mimeType, quality);
}

async function optimizeCompanionImage(source, options) {
  const maxEdge = boundedPositiveInteger(options.maxEdge, COMPANION_IMAGE_ATTACHMENT_MAX_EDGE);
  let decoded = await decodeImage(source, maxEdge, options);
  // Non-browser consumers may only have a binary reader. Permit a checked,
  // already-small image there. A failed browser decode never takes this path.
  if (!decoded) {
    if (Math.max(source.width, source.height) > maxEdge || source.size > MAX_SINGLE_OUTPUT_BYTES)
      throw decodeError();
    const dataUrl = source.dataUrl || (await readCompanionImageAsDataUrl(source.blob, options));
    return { dataUrl, width: source.width, height: source.height, reencoded: false };
  }
  let canvas;
  try {
    const { width, height } = checkDimensions(decoded.width, decoded.height);
    const rotated =
      (width > height && source.width < source.height) ||
      (width < height && source.width > source.height);
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const modelWidth = Math.max(1, Math.round(width * scale));
    const modelHeight = Math.max(1, Math.round(height * scale));
    canvas = (options.createCanvas || defaultCreateCanvas)(modelWidth, modelHeight);
    canvas.width = modelWidth;
    canvas.height = modelHeight;
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.fillStyle = '#fff';
    context.fillRect?.(0, 0, modelWidth, modelHeight);
    context.drawImage(decoded.image, 0, 0, modelWidth, modelHeight);
    decoded.release();
    decoded = null;
    const dataUrl = await canvasToDataUrl(canvas, options);
    const size = estimateCompanionImageDataUrlBytes(dataUrl);
    if (
      !COMPANION_IMAGE_ATTACHMENT_MIME_TYPES.includes(dataUrlMimeType(dataUrl)) ||
      !size ||
      size > MAX_SINGLE_OUTPUT_BYTES
    )
      throw decodeError();
    const originalWidth = rotated ? source.height : source.width;
    const originalHeight = rotated ? source.width : source.height;
    return {
      dataUrl,
      width: originalWidth,
      height: originalHeight,
      modelWidth,
      modelHeight,
      resized: modelWidth !== originalWidth || modelHeight !== originalHeight,
      reencoded: true
    };
  } finally {
    decoded?.release();
    // Explicitly release WebKit's canvas backing store between files.
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

function processedAttachment(input, metadata, optimized, index, options = {}) {
  const source = asObject(input);
  const processedDataUrl = optimized.dataUrl;
  const processedMimeType = dataUrlMimeType(processedDataUrl) || metadata.mimeType;
  const originalSize = metadata.size;
  const processedSize = estimateCompanionImageDataUrlBytes(processedDataUrl);
  const sourceWidth = positiveInteger(source.width, 0);
  const sourceHeight = positiveInteger(source.height, 0);
  const width = optimized.width || sourceWidth;
  const height = optimized.height || sourceHeight;
  const modelWidth = optimized.modelWidth || width;
  const modelHeight = optimized.modelHeight || height;
  const createId = options.createId;
  return {
    id:
      asText(source.id) ||
      (typeof createId === 'function'
        ? asText(createId('companion_image'))
        : `companion_image_${index + 1}`),
    kind: 'image',
    type: 'image',
    name: metadata.filename,
    filename: metadata.filename,
    mimeType: processedMimeType,
    originalMimeType: metadata.mimeType,
    size: processedSize,
    byteSize: processedSize,
    originalSize,
    processedSize,
    width,
    height,
    modelWidth,
    modelHeight,
    modelMaxEdge: boundedPositiveInteger(options.maxEdge, COMPANION_IMAGE_ATTACHMENT_MAX_EDGE),
    resized: optimized.resized === true,
    reencoded: optimized.reencoded === true,
    dataUrl: processedDataUrl
  };
}

async function prepareImage(input, index, options) {
  const metadata = validateCompanionImageAttachmentMeta(input, { ...options, index });
  if (!metadata.ok) return { ok: false, attachment: null, warnings: [], error: metadata.error };
  let source;
  try {
    source = await readImageSource(input, metadata, options);
    const optimized = await optimizeCompanionImage(source, options);
    const attachment = processedAttachment(
      input,
      { ...metadata, size: source.size },
      optimized,
      index,
      options
    );
    return { ok: true, attachment, warnings: [], error: null };
  } catch (error) {
    const problem =
      error instanceof AttachmentError
        ? error
        : source
          ? new AttachmentError(
              'image_processing_failed',
              'could not be resized. Try a smaller PNG or JPEG.'
            )
          : new AttachmentError(
              'image_read_failed',
              'could not be read. Try selecting the file again.'
            );
    return {
      ok: false,
      attachment: null,
      warnings: [],
      error: issue(problem.code, metadata.filename + ' ' + problem.message, metadata, index)
    };
  }
}

// Selection, paste and drop can race, including across conversation resets.
// Keep a single native decode in flight and do not retain its result in the queue.
let processing = Promise.resolve();

export function prepareCompanionImageAttachment(input, index = 0, options = {}) {
  const operation = processing.then(() => prepareImage(input, index, options));
  processing = operation.then(
    () => undefined,
    () => undefined
  );
  return operation;
}

function selectInputs(value, limit) {
  if (!value) return { selected: [], rejected: 0 };
  // A data URL is one attachment. Array.from(string) makes a huge character array.
  if (
    typeof value === 'string' ||
    typeof value.arrayBuffer === 'function' ||
    value.dataUrl ||
    value.data_url
  ) {
    return { selected: limit ? [value] : [], rejected: limit ? 0 : 1 };
  }
  if (Number.isSafeInteger(value.length)) {
    return {
      selected: Array.prototype.slice.call(value, 0, limit),
      rejected: Math.max(0, value.length - limit)
    };
  }
  const selected = [];
  if (typeof value[Symbol.iterator] !== 'function') {
    return { selected: limit ? [value] : [], rejected: limit ? 0 : 1 };
  }
  for (const item of value) {
    if (selected.length >= limit)
      return { selected, rejected: Math.max(1, (value.size || 0) - limit) };
    selected.push(item);
  }
  return { selected, rejected: 0 };
}

export async function processCompanionImageAttachments(value, options = {}) {
  const existingAttachments = Array.isArray(options.existingAttachments)
    ? options.existingAttachments
    : [];
  const existingCount = Math.max(
    existingAttachments.length,
    positiveInteger(options.existingCount, 0)
  );
  const maxCount = boundedPositiveInteger(options.maxCount, COMPANION_IMAGE_ATTACHMENT_MAX_COUNT);
  const availableCount = Math.max(0, maxCount - existingCount);
  const maxProcessedBytes = boundedPositiveInteger(
    options.maxProcessedBytes,
    COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES
  );
  const attachments = [];
  const errors = [];
  const warnings = [];
  let processedBytes = 0;
  let availablePixels = MAX_PREVIEW_PIXELS;
  for (const attachment of existingAttachments) {
    processedBytes += Math.max(
      Number(attachment?.processedSize || attachment?.byteSize || attachment?.size) || 0,
      estimateCompanionImageDataUrlBytes(inputDataUrl(attachment))
    );
    availablePixels -=
      positiveInteger(attachment?.modelWidth || attachment?.width, 0) *
      positiveInteger(attachment?.modelHeight || attachment?.height, 0);
  }
  processedBytes = Math.max(processedBytes, Number(options.existingProcessedBytes) || 0);
  const { selected, rejected } = selectInputs(value, availableCount);
  for (let index = 0; index < selected.length; index += 1) {
    if (processedBytes >= maxProcessedBytes || availablePixels <= 0) {
      errors.push(
        issue(
          'processed_images_too_large',
          'This message has reached its image limit. Remove some images or attach a smaller batch.',
          selected[index],
          existingCount + index
        )
      );
      break;
    }
    // Bound the total decoded preview area too. Many highly compressible
    // screenshots can fit the byte budget while exhausting the web process.
    const edge = Math.floor(Math.sqrt(availablePixels / (selected.length - index)));
    const maxEdge = Math.min(
      boundedPositiveInteger(options.maxEdge, COMPANION_IMAGE_ATTACHMENT_MAX_EDGE),
      Math.max(1, edge)
    );
    const prepared = await prepareCompanionImageAttachment(selected[index], existingCount + index, {
      ...options,
      maxEdge
    });
    if (!prepared.ok) {
      errors.push(prepared.error);
      continue;
    }
    const nextSize = Math.max(0, Number(prepared.attachment.processedSize) || 0);
    if (processedBytes + nextSize > maxProcessedBytes) {
      errors.push(
        issue(
          'processed_images_too_large',
          `${prepared.attachment.filename} would put this message over the ${formatCompanionImageBytes(maxProcessedBytes)} processed-image limit. Remove some images or attach a smaller batch.`,
          prepared.attachment,
          existingCount + index
        )
      );
      continue;
    }
    attachments.push(prepared.attachment);
    warnings.push(...prepared.warnings);
    processedBytes += nextSize;
    availablePixels -= prepared.attachment.modelWidth * prepared.attachment.modelHeight;
  }
  if (rejected) {
    errors.push(
      issue(
        'too_many_images',
        `Cavalry can attach up to ${maxCount} images per message. Remove ${rejected} ${rejected === 1 ? 'image' : 'images'} and try again.`,
        {},
        availableCount
      )
    );
  }
  return {
    attachments,
    errors,
    warnings,
    processedBytes,
    maxCount,
    maxProcessedBytes
  };
}
