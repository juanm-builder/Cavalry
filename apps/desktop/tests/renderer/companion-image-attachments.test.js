import { describe, expect, it, vi } from 'vitest';

import {
  COMPANION_IMAGE_ATTACHMENT_ACCEPT,
  COMPANION_IMAGE_ATTACHMENT_MAX_COUNT,
  COMPANION_IMAGE_ATTACHMENT_MAX_EDGE,
  COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES,
  COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_BYTES,
  COMPANION_IMAGE_ATTACHMENT_MIME_TYPES,
  COMPANION_IMAGE_ATTACHMENT_SUPPORTED_TYPES,
  estimateCompanionImageDataUrlBytes,
  getCompanionGifFrameCount,
  inferCompanionImageMimeType,
  isCompanionAnimatedGif,
  prepareCompanionImageAttachment,
  processCompanionImageAttachments,
  readCompanionImageAsDataUrl,
  validateCompanionImageAttachmentMeta
} from '../../src/renderer/features/assistant/companion-image-attachments.js';

function dataUrl(mimeType, bytes) {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
}

function image(name, mimeType, bytes) {
  return {
    name,
    type: mimeType,
    size: bytes.length,
    dataUrl: dataUrl(mimeType, bytes)
  };
}

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

// Header fixtures are used with fake browser decoders. No giant raster is allocated.
function pngHeader(width, height) {
  const bytes = Buffer.from(tinyPng);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function jpegHeader(width, height) {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe1, 0, 6, 0x45, 0x78, 0x69, 0x66, 0xff, 0xc2, 0, 11, 8, 0, 0, 0, 0, 1, 1,
    0x11, 0, 0xff, 0xd9
  ]);
  bytes.writeUInt16BE(height, 15);
  bytes.writeUInt16BE(width, 17);
  return bytes;
}

function fakeCanvas() {
  return {
    getContext: () => ({ drawImage: vi.fn(), fillRect: vi.fn() }),
    toDataURL: () => dataUrl('image/jpeg', [9, 8, 7, 6])
  };
}

function gifBytes(frameCount) {
  const header = Array.from(Buffer.from('GIF89a', 'ascii'));
  const logicalScreenDescriptor = [1, 0, 1, 0, 0, 0, 0];
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0];
  return Uint8Array.from([
    ...header,
    ...logicalScreenDescriptor,
    ...Array.from({ length: frameCount }, () => frame).flat(),
    0x3b
  ]);
}

describe('Companion image attachments', () => {
  it('exports UI-ready supported types and validates actionable file metadata', () => {
    expect(COMPANION_IMAGE_ATTACHMENT_MAX_COUNT).toBe(50);
    expect(COMPANION_IMAGE_ATTACHMENT_MAX_EDGE).toBe(1536);
    expect(COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES).toBe(16 * 1024 * 1024);
    expect(COMPANION_IMAGE_ATTACHMENT_ACCEPT).toContain('.gif');
    expect(COMPANION_IMAGE_ATTACHMENT_MIME_TYPES).toContain('image/webp');
    expect(COMPANION_IMAGE_ATTACHMENT_SUPPORTED_TYPES).toContain('non-animated GIF');
    expect(inferCompanionImageMimeType({ name: 'receipt.jpeg' })).toBe('image/jpeg');

    expect(
      validateCompanionImageAttachmentMeta({ name: 'receipt.png', type: 'image/png', size: 400 })
    ).toMatchObject({ ok: true, filename: 'receipt.png', mimeType: 'image/png', size: 400 });
    expect(
      validateCompanionImageAttachmentMeta({
        name: 'receipt.svg',
        type: 'image/svg+xml',
        size: 400
      })
    ).toMatchObject({
      ok: false,
      error: {
        code: 'unsupported_image_type',
        message: expect.stringMatching(/Choose PNG, JPEG, WebP, or a non-animated GIF/)
      }
    });
    expect(
      validateCompanionImageAttachmentMeta({ name: 'empty.png', type: 'image/png', size: 0 })
    ).toMatchObject({
      ok: false,
      error: { code: 'empty_image', message: expect.stringMatching(/empty or could not be read/) }
    });
  });

  it('reads browser File objects as data URLs and can accept an existing data URL', async () => {
    const expected = dataUrl('image/png', [1, 2, 3]);
    class FakeFileReader {
      readAsDataURL(file) {
        this.result = file.result;
        this.onload();
      }
    }

    await expect(
      readCompanionImageAsDataUrl(
        { name: 'receipt.png', type: 'image/png', size: 3, result: expected },
        { FileReader: FakeFileReader }
      )
    ).resolves.toBe(expected);
    await expect(readCompanionImageAsDataUrl({ dataUrl: expected })).resolves.toBe(expected);
    expect(estimateCompanionImageDataUrlBytes(expected)).toBe(3);
  });

  it('accepts at least 40 images, preserves input order, and caps a message at 50', async () => {
    const forty = Array.from({ length: 40 }, (_value, index) =>
      image(`receipt-${String(index).padStart(2, '0')}.png`, 'image/png', tinyPng)
    );
    const result = await processCompanionImageAttachments(forty);

    expect(result.attachments).toHaveLength(40);
    expect(result.errors).toEqual([]);
    expect(result.attachments.map((attachment) => attachment.name)).toEqual(
      forty.map((item) => item.name)
    );
    expect(result.processedBytes).toBe(40 * tinyPng.length);

    const fiftyOne = Array.from({ length: 51 }, (_value, index) =>
      image(`scan-${index}.png`, 'image/png', tinyPng)
    );
    const capped = await processCompanionImageAttachments(fiftyOne);

    expect(capped.attachments).toHaveLength(50);
    expect(capped.errors).toEqual([
      expect.objectContaining({
        code: 'too_many_images',
        message: 'Cavalry can attach up to 50 images per message. Remove 1 image and try again.'
      })
    ]);
  });

  it('enforces aggregate processed size while continuing to consider later images', async () => {
    const result = await processCompanionImageAttachments(
      [
        image('first.png', 'image/png', tinyPng),
        image('too-large.png', 'image/png', tinyPng),
        image('small.gif', 'image/gif', gifBytes(1))
      ],
      { maxProcessedBytes: 100 }
    );

    expect(result.attachments.map((attachment) => attachment.name)).toEqual([
      'first.png',
      'small.gif'
    ]);
    expect(result.processedBytes).toBe(tinyPng.length + gifBytes(1).length);
    expect(result.errors).toEqual([
      expect.objectContaining({
        code: 'processed_images_too_large',
        filename: 'too-large.png',
        message: expect.stringMatching(/over the 100 B processed-image limit/)
      })
    ]);
  });

  it('resizes and re-encodes with createImageBitmap and canvas when available', async () => {
    const close = vi.fn();
    const drawImage = vi.fn();
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toDataURL: vi.fn(() => dataUrl('image/jpeg', [9, 8, 7, 6]))
    };
    const createImageBitmap = vi.fn(async () => ({ width: 4000, height: 2000, close }));
    const createCanvas = vi.fn(() => canvas);

    const result = await prepareCompanionImageAttachment(
      image('wide.png', 'image/png', pngHeader(4000, 2000)),
      0,
      { createImageBitmap, createCanvas }
    );

    expect(result.ok).toBe(true);
    expect(result.attachment).toMatchObject({
      mimeType: 'image/jpeg',
      originalMimeType: 'image/png',
      width: 4000,
      height: 2000,
      modelWidth: 1536,
      modelHeight: 768,
      resized: true,
      reencoded: true,
      processedSize: 4
    });
    expect(createCanvas).toHaveBeenCalledWith(1536, 768);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1536, 768);
    expect(close).toHaveBeenCalledOnce();
  });

  it('does not send an original image after the browser rejects its contents', async () => {
    const original = image('broken.png', 'image/png', tinyPng);
    const result = await prepareCompanionImageAttachment(original, 0, {
      createImageBitmap: vi.fn(async () => {
        throw new Error('Decoder unavailable');
      }),
      createCanvas: vi.fn()
    });

    expect(result).toMatchObject({
      ok: false,
      attachment: null,
      error: { code: 'image_decode_failed', filename: 'broken.png' }
    });
  });

  it('reads a bounded JPEG header and asks the browser to resize a 48 MP photo before drawing', async () => {
    const file = new File([jpegHeader(8064, 6048), new Uint8Array(2 * 1024 * 1024)], 'photo.jpg', {
      type: 'image/jpeg'
    });
    const readOriginal = vi.spyOn(file, 'arrayBuffer');
    const slice = vi.spyOn(file, 'slice');
    const close = vi.fn();
    const createImageBitmap = vi.fn(async () => ({ width: 1536, height: 1152, close }));
    const canvas = fakeCanvas();
    canvas.toBlob = vi.fn((done) => {
      expect(close).toHaveBeenCalledOnce();
      done(new Blob([tinyPng], { type: 'image/png' }));
    });
    const result = await prepareCompanionImageAttachment(file, 0, {
      createImageBitmap,
      createCanvas: () => canvas
    });
    expect(readOriginal).not.toHaveBeenCalled();
    expect(slice).toHaveBeenCalledWith(0, 1024 * 1024);
    expect(createImageBitmap).toHaveBeenCalledWith(file, {
      resizeWidth: 1536,
      resizeQuality: 'high'
    });
    expect(result).toMatchObject({
      ok: true,
      attachment: {
        width: 8064,
        height: 6048,
        modelWidth: 1536,
        modelHeight: 1152,
        originalSize: file.size,
        resized: true,
        processedSize: tinyPng.length
      }
    });
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('accepts extensionless paste files, empty file types from Finder and a single data URL', async () => {
    const paste = new File([tinyPng], 'image', { type: 'image/png' });
    const finder = new File([tinyPng], 'receipt.PNG');
    const generic = new File([tinyPng], 'photo.png', { type: 'application/octet-stream' });
    const batch = await processCompanionImageAttachments([paste, finder, generic]);
    expect(batch.errors).toEqual([]);
    expect(batch.attachments.map((item) => item.name)).toEqual([
      'image',
      'receipt.PNG',
      'photo.png'
    ]);
    expect(
      batch.attachments.every((item) => item.dataUrl.startsWith('data:image/png;base64,'))
    ).toBe(true);
    const single = await processCompanionImageAttachments(dataUrl('image/png', tinyPng));
    expect(single.attachments).toHaveLength(1);
    expect(single.processedBytes).toBe(tinyPng.length);
  });

  it('rejects invalid, unsupported, empty and oversized files before decode and keeps processing', async () => {
    const createImageBitmap = vi.fn(async () => ({ width: 1, height: 1, close: vi.fn() }));
    const oversizedRead = vi.fn();
    const result = await processCompanionImageAttachments(
      [
        new File(['bad'], 'bad.png', { type: 'image/png' }),
        new File(['svg'], 'spoof.png', { type: 'image/svg+xml' }),
        new File([tinyPng], 'renamed.jpg', { type: 'image/jpeg' }),
        'data:image/png;base64,',
        'data:image/png;base64,AAAA....',
        {
          name: 'big.jpg',
          type: 'image/jpeg',
          size: COMPANION_IMAGE_ATTACHMENT_MAX_SOURCE_BYTES + 1,
          arrayBuffer: oversizedRead
        },
        {
          name: 'denied.png',
          size: 10,
          arrayBuffer: async () => {
            throw new Error('private file path');
          }
        },
        image('ok.png', 'image/png', tinyPng)
      ],
      { createImageBitmap, createCanvas: fakeCanvas }
    );
    expect(result.errors.map((error) => error.code)).toEqual([
      'invalid_image_data',
      'unsupported_image_type',
      'invalid_image_data',
      'empty_image',
      'invalid_image_data',
      'source_image_too_large',
      'image_read_failed'
    ]);
    expect(oversizedRead).not.toHaveBeenCalled();
    expect(createImageBitmap).toHaveBeenCalledTimes(1);
    expect(result.attachments.map((item) => item.name)).toEqual(['ok.png']);
    expect(result.errors.at(-1).message).not.toContain('private file path');
  });

  it('limits compressed dimensions for PNG, JPEG, WebP and GIF and checks GIF frame bounds', async () => {
    const createImageBitmap = vi.fn();
    const gif = gifBytes(1);
    gif[6] = 255;
    gif[7] = 255;
    const frame = gifBytes(1);
    frame[18] = 255;
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0);
    webp.write('WEBPVP8X', 8);
    webp.writeUIntLE(9000, 24, 3);
    webp.writeUIntLE(9000, 27, 3);
    const result = await processCompanionImageAttachments(
      [
        image('a.png', 'image/png', pngHeader(10000, 10000)),
        image('b.jpeg', 'image/jpeg', jpegHeader(20000, 1)),
        image('c.webp', 'image/webp', webp),
        image('d.gif', 'image/gif', gif),
        image('e.gif', 'image/gif', frame),
        image('f.png', 'image/png', pngHeader(1, 0))
      ],
      { createImageBitmap }
    );
    expect(result.errors.map((error) => error.code)).toEqual([
      'image_dimensions_too_large',
      'image_dimensions_too_large',
      'image_dimensions_too_large',
      'image_dimensions_too_large',
      'invalid_gif',
      'invalid_image_data'
    ]);
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(result.attachments).toEqual([]);
  });

  it('uses the data URL fallback for small photos if WebKit cannot create a bitmap', async () => {
    const release = vi.fn();
    const sources = [];
    class LoadableImage {
      naturalWidth = 1;
      naturalHeight = 1;
      removeAttribute = release;
      set src(url) {
        sources.push(url);
        this.onload();
      }
    }
    const result = await processCompanionImageAttachments(
      [
        new File([tinyPng], 'clipboard.png', { type: 'image/png' }),
        image('large.png', 'image/png', pngHeader(8000, 6000))
      ],
      {
        createImageBitmap: vi.fn().mockRejectedValue(new Error('decoder unavailable')),
        Image: LoadableImage,
        createCanvas: fakeCanvas
      }
    );
    expect(sources).toEqual([dataUrl('image/png', tinyPng)]);
    expect(release).toHaveBeenCalledWith('src');
    expect(result.attachments.map((item) => item.name)).toEqual(['clipboard.png']);
    expect(result.errors[0]).toMatchObject({ code: 'image_decode_failed', filename: 'large.png' });
  });

  it('releases the decoder and canvas even when canvas export fails', async () => {
    const close = vi.fn();
    const canvas = { ...fakeCanvas(), toBlob: (done) => done(null) };
    const result = await prepareCompanionImageAttachment(
      image('receipt.png', 'image/png', tinyPng),
      0,
      {
        createImageBitmap: async () => ({ width: 1, height: 1, close }),
        createCanvas: () => canvas
      }
    );
    expect(result.ok).toBe(false);
    expect(result.attachment).toBeNull();
    expect(close).toHaveBeenCalledOnce();
    expect(canvas).toMatchObject({ width: 0, height: 0 });
  });

  it('serializes overlapping batches and bounds the aggregate preview area', async () => {
    let active = 0;
    let peak = 0;
    const options = {
      createImageBitmap: async () => {
        active++;
        peak = Math.max(active, peak);
        await Promise.resolve();
        return { width: 2000, height: 2000, close: () => active-- };
      },
      createCanvas: fakeCanvas
    };
    const photo = image('large.png', 'image/png', pngHeader(2000, 2000));
    const [batch, single] = await Promise.all([
      processCompanionImageAttachments(Array(40).fill(photo), options),
      prepareCompanionImageAttachment(photo, 0, options)
    ]);
    expect(peak).toBe(1);
    expect(active).toBe(0);
    expect(single.attachment.modelWidth).toBe(1536);
    expect(batch.attachments).toHaveLength(40);
    const pixels = batch.attachments.reduce(
      (sum, item) => sum + item.modelWidth * item.modelHeight,
      0
    );
    expect(pixels).toBeLessThanOrEqual(32 * 1024 * 1024);
  });

  it('checks actual data URL bytes against per-image and remaining message limits', async () => {
    const input = { ...image('large.png', 'image/png', tinyPng), size: 1 };
    const createImageBitmap = vi.fn();
    const perFile = await prepareCompanionImageAttachment(input, 0, {
      maxSourceBytes: 10,
      createImageBitmap
    });
    expect(perFile.error.code).toBe('source_image_too_large');
    const full = await processCompanionImageAttachments([input], {
      existingProcessedBytes: 1,
      existingAttachments: [input],
      maxProcessedBytes: tinyPng.length,
      createImageBitmap
    });
    expect(full.errors[0].code).toBe('processed_images_too_large');
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('closes a late bitmap without starting a second decoder while it is outstanding', async () => {
    vi.useFakeTimers();
    try {
      let finish;
      const close = vi.fn();
      const source = image('slow.png', 'image/png', tinyPng);
      const createImageBitmap = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            })
        )
        .mockResolvedValue({ width: 1, height: 1, close });
      const options = { createImageBitmap, createCanvas: fakeCanvas };
      const pending = prepareCompanionImageAttachment(source, 0, options);
      await vi.advanceTimersByTimeAsync(15001);
      expect((await pending).error.code).toBe('image_processing_timeout');
      expect((await prepareCompanionImageAttachment(source, 0, options)).error.code).toBe(
        'image_decoder_busy'
      );
      expect(createImageBitmap).toHaveBeenCalledOnce();
      finish({ width: 1, height: 1, close });
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
      expect((await prepareCompanionImageAttachment(source, 0, options)).ok).toBe(true);
      expect(close).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rechecks decoded dimensions and never allocates a canvas for invalid bitmaps', async () => {
    const close = vi.fn();
    const createCanvas = vi.fn();
    const result = await prepareCompanionImageAttachment(
      image('bad.png', 'image/png', tinyPng),
      0,
      {
        createImageBitmap: async () => ({ width: 10000, height: 10000, close }),
        createCanvas
      }
    );
    expect(result.error.code).toBe('image_dimensions_too_large');
    expect(createCanvas).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('uses the oriented aspect ratio even when the decoder ignores resize hints', async () => {
    const result = await prepareCompanionImageAttachment(
      image('portrait.jpg', 'image/jpeg', jpegHeader(4032, 3024)),
      0,
      {
        createImageBitmap: async () => ({ width: 3024, height: 4032, close: vi.fn() }),
        createCanvas: fakeCanvas
      }
    );
    expect(result.attachment).toMatchObject({
      width: 3024,
      height: 4032,
      modelWidth: 1152,
      modelHeight: 1536
    });
  });

  it('recognizes both lossy and lossless WebP dimensions before the native decoder runs', async () => {
    const lossy = Buffer.alloc(30);
    lossy.write('RIFF', 0);
    lossy.write('WEBPVP8 ', 8);
    lossy.set([0x9d, 0x01, 0x2a], 23);
    lossy.writeUInt16LE(8000, 26);
    lossy.writeUInt16LE(8000, 28);
    const lossless = Buffer.from(lossy);
    lossless.write('VP8L', 12);
    lossless[20] = 0x2f;
    lossless.writeUInt32LE(7999 | (7999 << 14), 21);
    const createImageBitmap = vi.fn();
    const result = await processCompanionImageAttachments(
      [lossy, lossless].map((bytes) => image('large.webp', 'image/webp', bytes)),
      { createImageBitmap }
    );
    expect(result.errors.map((error) => error.code)).toEqual([
      'image_dimensions_too_large',
      'image_dimensions_too_large'
    ]);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('accepts still GIFs and rejects animated GIFs with a conversion instruction', async () => {
    const stillBytes = gifBytes(1);
    const animatedBytes = gifBytes(2);
    const stillDataUrl = dataUrl('image/gif', stillBytes);
    const animatedDataUrl = dataUrl('image/gif', animatedBytes);

    expect(getCompanionGifFrameCount(stillDataUrl)).toBe(1);
    expect(getCompanionGifFrameCount(animatedDataUrl)).toBe(2);
    expect(isCompanionAnimatedGif(stillDataUrl)).toBe(false);
    expect(isCompanionAnimatedGif(animatedDataUrl)).toBe(true);

    const still = await prepareCompanionImageAttachment(
      { name: 'still.gif', type: 'image/gif', size: stillBytes.length, dataUrl: stillDataUrl },
      0
    );
    const animated = await prepareCompanionImageAttachment(
      {
        name: 'animated.gif',
        type: 'image/gif',
        size: animatedBytes.length,
        dataUrl: animatedDataUrl
      },
      0
    );

    expect(still).toMatchObject({ ok: true, attachment: { mimeType: 'image/gif' } });
    expect(animated).toMatchObject({
      ok: false,
      error: {
        code: 'animated_gif_not_supported',
        message: expect.stringMatching(/Export one frame as PNG, JPEG, or WebP/)
      }
    });
  });
});
