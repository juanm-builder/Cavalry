import {
  COMPANION_IMAGE_ATTACHMENT_MAX_COUNT as MAX_FILES,
  COMPANION_IMAGE_ATTACHMENT_MAX_PROCESSED_BYTES as MAX_BYTES,
  COMPANION_IMAGE_ATTACHMENT_MIME_TYPES,
  estimateCompanionImageDataUrlBytes,
  inferCompanionImageMimeType,
  processCompanionImageAttachments
} from './companion-image-attachments.js';
import { sampleVideoFrames } from './companion-video-frames.js';

const TEXT_BYTES = 32 * 1024;
const AUDIO_TYPES = new Map([
  ['mp3', 'audio/mpeg'],
  ['mpga', 'audio/mpeg'],
  ['mpeg', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['wav', 'audio/wav'],
  ['ogg', 'audio/ogg'],
  ['flac', 'audio/flac'],
  ['webm', 'audio/webm']
]);
const DOCUMENT_TYPES = new Map([
  ['pdf', 'application/pdf'],
  ['doc', 'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['ppt', 'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['odt', 'application/vnd.oasis.opendocument.text'],
  ['rtf', 'application/rtf']
]);

function describeFile(file, createId) {
  const name =
    String(file.name || 'Attachment')
      .split(/[/\\]/)
      .pop()
      .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '')
      .trim()
      .slice(-220) || 'Attachment';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  let mimeType = (file.type || 'application/octet-stream').toLowerCase();
  let kind = 'file';
  if (DOCUMENT_TYPES.has(ext)) {
    kind = 'document';
    mimeType = DOCUMENT_TYPES.get(ext);
  } else if (
    mimeType.startsWith('video/') ||
    (/^(mp4|m4v|mov|mkv|avi|webm)$/.test(ext) && !mimeType.startsWith('audio/'))
  ) {
    kind = 'video';
  } else if (AUDIO_TYPES.has(ext) || mimeType.startsWith('audio/')) {
    kind = 'audio';
    mimeType = AUDIO_TYPES.get(ext) || mimeType;
  } else if (
    mimeType.startsWith('text/') ||
    /^(txt|md|csv|tsv|json|jsonl|xml|log|yaml|yml|ofx|qif|html|js|ts|py|sql)$/.test(ext)
  ) {
    kind = 'text';
  }
  return { id: createId('attachment'), kind, name, mimeType, sizeBytes: file.size, file };
}

export function filesFromTransfer(transfer) {
  const files = Array.from(transfer?.files || []);
  if (files.length) return files;
  return Array.from(transfer?.items || [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile?.())
    .filter(Boolean);
}

export async function processCompanionAttachments(files, { createId, existingAttachments }) {
  const selected = files.slice(0, Math.max(0, MAX_FILES - existingAttachments.length));
  const photos = [];
  const others = [];
  for (const file of selected) {
    if (COMPANION_IMAGE_ATTACHMENT_MIME_TYPES.includes(inferCompanionImageMimeType(file)))
      photos.push(file);
    else others.push(describeFile(file, createId));
  }
  const result = await processCompanionImageAttachments(photos, {
    createId,
    existingAttachments: existingAttachments.filter((a) => a.kind === 'image')
  });
  if (selected.length < files.length)
    result.errors.push({ message: `You can attach up to ${MAX_FILES} files per message.` });
  return { ...result, attachments: [...result.attachments, ...others] };
}

function accessMode(item, settings) {
  const openai = settings.provider === 'openai';
  if (!item.sizeBytes) return 'metadata';
  if (item.kind === 'text') return 'text';
  if (item.kind === 'video' && (openai || settings.mmprojPath)) return 'frames';
  if (item.sizeBytes > MAX_BYTES || !openai) return 'metadata';
  if (item.kind === 'audio' && Array.from(AUDIO_TYPES.values()).includes(item.mimeType))
    return 'audio';
  if (item.kind === 'document' && settings.apiMode !== 'chat_completions') return 'document';
  return 'metadata';
}

export function attachmentSharingLabel(item, settings) {
  switch (accessMode(item, settings)) {
    case 'frames':
      return 'Sampled frames only';
    case 'text':
      return item.sizeBytes > TEXT_BYTES ? 'First 32 KB of text' : 'Text';
    case 'audio':
      return 'Transcribe with OpenAI on send';
    case 'document':
      return 'Send document to OpenAI';
    default:
      return item.sizeBytes > MAX_BYTES && ['document', 'audio'].includes(item.kind)
        ? 'File details only · over 16 MB'
        : 'File details only';
  }
}

function readBlob(blob, signal, method) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const cancel = () => reader.abort();
    const finish = () => {
      signal.removeEventListener('abort', cancel);
      if (reader.error || signal.aborted || typeof reader.result !== 'string')
        reject(new Error('File could not be read.'));
      else resolve(reader.result);
    };
    reader.onload = finish;
    reader.onerror = reader.onabort = finish;
    signal.addEventListener('abort', cancel, { once: true });
    reader[method](blob);
  });
}

function imageBytes(item) {
  return estimateCompanionImageDataUrlBytes(item.dataUrl);
}

// Keep the current message intact. Older thumbnails are optional context and may
// exceed the bridge's payload limit after base64 encoding. Preserve all chat text.
export function fitAttachmentHistory(history, images, documentBytes = 0) {
  let slots = MAX_FILES - images.length;
  let bytes = MAX_BYTES - documentBytes - images.reduce((sum, image) => sum + imageBytes(image), 0);
  return history
    .slice()
    .reverse()
    .map((message) => ({
      ...message,
      images: (message.images || []).filter((item) => {
        if (!item?.dataUrl || item.kind !== 'image' || slots <= 0) return false;
        const size = imageBytes(item);
        if (!size || size > bytes) return false;
        slots--;
        bytes -= size;
        return true;
      })
    }))
    .reverse();
}

export async function prepareCompanionTurn(attachments, { advisor, settings, requestId, signal }) {
  const images = attachments.filter((item) => item.kind === 'image');
  const evidence = [];
  const documents = [];
  const files = attachments.filter((item) => item.kind !== 'image');
  const documentBytes = files
    .filter((item) => accessMode(item, settings) === 'document')
    .reduce((sum, item) => sum + item.sizeBytes, 0);
  let remaining =
    MAX_BYTES - documentBytes - images.reduce((sum, item) => sum + imageBytes(item), 0);
  const audio = [];
  const audioBytes = files
    .filter((item) => accessMode(item, settings) === 'audio')
    .reduce((sum, item) => sum + item.sizeBytes, 0);
  let framesLeft = Math.min(12, MAX_FILES - images.length);
  let textLeft = TEXT_BYTES * 2;
  const overLimit = () => new Error('These files exceed the message limit. Send a smaller batch.');
  if (remaining < 0 || audioBytes > MAX_BYTES) throw overLimit();
  for (const item of files) {
    signal.throwIfAborted();
    const { name, mimeType, sizeBytes, file } = item;
    const entry = { name, mimeType, sizeBytes };
    const mode = accessMode(item, settings);
    if (mode === 'text') {
      const bytes = Math.min(sizeBytes, TEXT_BYTES);
      if (bytes > textLeft) throw overLimit();
      const text = await readBlob(file.slice(0, bytes), signal, 'readAsText');
      if (text.includes('\u0000'))
        throw new Error('This file contains binary data. Export it as UTF-8 text and try again.');
      entry.text = text;
      entry.truncated = bytes < sizeBytes;
      textLeft -= bytes;
    } else if (mode === 'document') {
      const data = await readBlob(file.slice(0, sizeBytes, mimeType), signal, 'readAsDataURL');
      documents.push({ type: 'input_file', filename: name, file_data: data });
      entry.content = 'Attached document';
    } else if (mode === 'audio') {
      audio.push({ entry, file });
    } else if (mode === 'frames') {
      if (!framesLeft) throw overLimit();
      let frames;
      try {
        frames = await sampleVideoFrames(file, signal, Math.min(3, framesLeft));
      } catch {
        throw new Error(
          'Could not read video frames. Try an H.264 MP4 or MOV, or attach screenshots.'
        );
      }
      for (const frame of frames) {
        remaining -= imageBytes(frame);
        if (remaining < 0) throw overLimit();
        images.push({ ...frame, name: `${name} · ${frame.name}` });
      }
      entry.sampledFrames = frames.map((frame) => frame.name);
      framesLeft -= frames.length;
    } else {
      entry.content = 'File details only. The contents are unavailable.';
    }
    evidence.push(entry);
  }
  // Validate local inputs and budgets before the first network operation.
  if (audio.length && textLeft < audio.length) throw overLimit();
  for (const clip of audio) {
    const encoded = await readBlob(clip.file, signal, 'readAsDataURL');
    clip.audioBase64 = encoded.slice(encoded.indexOf(',') + 1);
  }
  for (const [index, clip] of audio.entries()) {
    signal.throwIfAborted();
    const { entry } = clip;
    const response = await advisor.invoke('transcribeAudio', {
      requestId,
      mimeType: entry.mimeType,
      attachment: true,
      audioBase64: clip.audioBase64,
      prompt: 'Transcribe the attached recording faithfully. Preserve names, dates and amounts.'
    });
    signal.throwIfAborted();
    if (!response?.ok || !response.text?.trim())
      throw new Error(
        'Could not transcribe the recording. Check the audio format and connection, then try again.'
      );
    const share = Math.floor(textLeft / (audio.length - index));
    entry.transcript = response.text.slice(0, share);
    entry.truncated = entry.transcript.length < response.text.length;
    textLeft -= entry.transcript.length;
  }
  return { images, evidence, documents, documentBytes };
}
