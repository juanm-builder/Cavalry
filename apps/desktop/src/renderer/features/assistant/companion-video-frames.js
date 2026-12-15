// Decode locally. The original video and its audio never leave the web view.
function waitForVideo(video, event, signal, start) {
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', fail);
      signal.removeEventListener('abort', fail);
      if (error) reject(error);
      else resolve();
    };
    const ready = () => finish();
    const fail = () => finish(new Error('Could not decode video.'));
    const timer = setTimeout(fail, 8000);
    video.addEventListener(event, ready);
    video.addEventListener('error', fail);
    signal.addEventListener('abort', fail);
    if (signal.aborted) return fail();
    try {
      start();
    } catch {
      fail();
    }
  });
}

export async function sampleVideoFrames(file, signal, count) {
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  const url = URL.createObjectURL(file);
  try {
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    await waitForVideo(video, 'loadedmetadata', signal, () => {
      video.src = url;
    });
    const { videoWidth: width, videoHeight: height, duration } = video;
    if (
      !width ||
      !height ||
      width * height > 34_000_000 ||
      !Number.isFinite(duration) ||
      duration <= 0
    ) {
      throw new Error('Unsupported video format.');
    }
    const scale = Math.min(1, 896 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    const frames = [];
    const samples = Math.min(count, Math.ceil(duration));
    for (let i = 0; i < samples; i++) {
      const time = (duration * (i + 0.5)) / samples;
      await waitForVideo(video, 'seeked', signal, () => {
        video.currentTime = time;
      });
      if (video.readyState < 2) throw new Error('No video frame.');
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      if (!dataUrl.startsWith('data:image/jpeg;base64,')) throw new Error('Invalid video frame.');
      frames.push({ kind: 'image', name: `Video frame at ${time.toFixed(1)}s`, dataUrl });
    }
    return frames;
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
    canvas.width = canvas.height = 0;
  }
}
