const { createHmac } = require('node:crypto');
const { UUID } = require('./yardPhotoDiscordReviewPolicy');

const maxBytes = 3 * 1024 * 1024;

function derivePreviewKey(key) {
  return typeof key === 'string' && key.length >= 32
    ? createHmac('sha256', key).update('yard-photo-beta:discord-preview:v1').digest('hex')
    : undefined;
}

async function readPhoto(fetcher, key, requestId, { id, bytes }, index) {
  if (!UUID.test(requestId || '') || !UUID.test(id || '') || !Number.isSafeInteger(bytes) || bytes <= 0 ||
      bytes > maxBytes) throw new Error('Invalid preview metadata');
  const response = await fetcher(`https://www.jalopybot.com/api/yard-photo-beta/requests/${requestId}/photos/${id}`, {
    headers: { 'X-Yard-Photo-Preview-Key': key },
    signal: AbortSignal.timeout(6000),
    redirect: 'error',
  });
  if (!response.ok || response.headers.get('content-type') !== 'image/webp' || !response.body) {
    throw new Error('Preview is unavailable');
  }
  const attachment = await readWebp(response.body, bytes);
  return { attachment, name: `yard-photo-${index + 1}.webp` };
}

async function readWebp(body, bytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > bytes) throw new Error('Preview size did not match');
    chunks.push(Buffer.from(chunk));
  }
  if (size !== bytes) throw new Error('Preview size did not match');
  const attachment = Buffer.concat(chunks, size);
  if (size < 12 || !attachment.subarray(0, 4).equals(Buffer.from('RIFF')) ||
      !attachment.subarray(8, 12).equals(Buffer.from('WEBP'))) throw new Error('Preview was not a WebP');
  return attachment;
}

function previewPhotos(fetcher, key, requestId, photos) {
  if (!/^[a-f0-9]{64}$/.test(key || '') || !Array.isArray(photos) ||
      photos.length < 1 || photos.length > 3 || new Set(photos.map(({ id }) => id)).size !== photos.length) {
    throw new Error('Invalid preview request');
  }
  return Promise.all(photos.map((photo, index) => readPhoto(fetcher, key, requestId, photo, index)));
}

function imageEmbeds(base, files) {
  return files.map(({ name }, index) => ({
    ...(index === 0 ? base : {}),
    image: { url: `attachment://${name}` },
  }));
}

module.exports = { derivePreviewKey, previewPhotos, imageEmbeds };
