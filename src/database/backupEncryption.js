'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID, createHash, createCipheriv, createDecipheriv } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGzip, createGunzip } = require('node:zlib');
const { databaseName, manifestName, localFile, localDirectory, verifySnapshot } = require('./failoverSnapshot');

const magic = Buffer.from('JALOPY-STATE-AESGCM1\n', 'ascii');
const nonceSize = 12;
const tagSize = 16;
const headerSize = magic.length + nonceSize;
const maxPlaintext = 8 * 1024 ** 3;

function keyBytes(file) {
  const key = fs.readFileSync(localFile(file));
  if (key.length !== 32) throw Error('Invalid 32-byte encryption key.');
  if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0) {
    throw Error('Encryption key must be owner-only.');
  }
  return key;
}

function initKey(file) {
  if (!path.isAbsolute(file)) throw Error('Absolute encryption key path required.');
  localDirectory(path.dirname(file));
  fs.writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
}

async function* pack(dir, manifest) {
  const encoded = Buffer.from(JSON.stringify(manifest), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(encoded.length);
  yield length;
  yield encoded;
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of fs.createReadStream(path.join(dir, databaseName))) {
    bytes += chunk.length;
    hash.update(chunk);
    yield chunk;
  }
  if (bytes !== manifest.bytes || hash.digest('hex') !== manifest.sha256) {
    throw Error('Snapshot changed while being encrypted.');
  }
}

async function seal({ snapshot, keyFile, output, requireFull = false }) {
  const manifest = verifySnapshot(snapshot, { requireFull });
  if (!path.isAbsolute(output)) throw Error('Absolute ciphertext path required.');
  localDirectory(path.dirname(output));
  if (fs.existsSync(output)) throw Error('Refusing to overwrite ciphertext.');
  const nonce = randomBytes(nonceSize);
  const header = Buffer.concat([magic, nonce]);
  const cipher = createCipheriv('aes-256-gcm', keyBytes(keyFile), nonce);
  cipher.setAAD(header);
  const pending = output + '.pending-' + randomUUID();
  fs.writeFileSync(pending, header, { flag: 'wx', mode: 0o600 });
  try {
    await pipeline(Readable.from(pack(snapshot, manifest)), createGzip(), cipher, fs.createWriteStream(pending, { flags: 'a' }));
    fs.appendFileSync(pending, cipher.getAuthTag());
    // Publishing via an exclusive hard link refuses existing filenames on POSIX and NTFS.
    fs.linkSync(pending, output);
  } finally {
    fs.unlinkSync(pending);
  }
  return { ciphertext: output };
}

function parts(file) {
  const size = fs.statSync(localFile(file)).size;
  if (size <= headerSize + tagSize) throw Error('Truncated encrypted backup.');
  const fd = fs.openSync(file, 'r');
  const header = Buffer.alloc(headerSize);
  const tag = Buffer.alloc(tagSize);
  try {
    fs.readSync(fd, header, 0, header.length, 0);
    fs.readSync(fd, tag, 0, tag.length, size - tagSize);
  } finally {
    fs.closeSync(fd);
  }
  if (!header.subarray(0, magic.length).equals(magic)) throw Error('Unknown encrypted backup format.');
  return { header, tag, size, nonce: header.subarray(magic.length) };
}

function bounded() {
  let bytes = 0;
  return new Transform({
    transform(chunk, _, done) {
      bytes += chunk.length;
      if (bytes > maxPlaintext) return done(Error('Backup exceeds safety limit.'));
      done(null, chunk);
    },
  });
}

function unpackManifest(packed, dir) {
  const fd = fs.openSync(packed, 'r');
  try {
    const length = Buffer.alloc(4);
    if (fs.readSync(fd, length, 0, 4, 0) !== 4) throw Error('Invalid decrypted metadata.');
    const n = length.readUInt32BE();
    if (n < 2 || n > 65536) throw Error('Invalid decrypted metadata length.');
    const json = Buffer.alloc(n);
    if (fs.readSync(fd, json, 0, n, 4) !== n) throw Error('Truncated decrypted metadata.');
    fs.writeFileSync(path.join(dir, manifestName), json, { flag: 'wx', mode: 0o600 });
    return 4 + n;
  } finally {
    fs.closeSync(fd);
  }
}

async function restore({ ciphertext, keyFile, output, requireFull = true, maxAgeHours, expectedSource }) {
  const parent = localDirectory(output);
  const { header, tag, size, nonce } = parts(ciphertext);
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(keyFile), nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  // Decrypted data is never published until the authentication tag and DB checks pass.
  const pending = fs.mkdtempSync(path.join(parent, '.jalopy-state-'));
  fs.chmodSync(pending, 0o700);
  const packed = path.join(pending, 'payload.pending');
  try {
    await pipeline(fs.createReadStream(ciphertext, { start: headerSize, end: size - tagSize - 1 }),
      decipher, createGunzip(), bounded(), fs.createWriteStream(packed, { flags: 'wx', mode: 0o600 }));
    const start = unpackManifest(packed, pending);
    await pipeline(fs.createReadStream(packed, { start }),
      fs.createWriteStream(path.join(pending, databaseName), { flags: 'wx', mode: 0o600 }));
    const manifest = verifySnapshot(pending, { requireFull, maxAgeHours, expectedSource });
    fs.unlinkSync(packed);
    const directory = path.join(parent, 'restored-' + randomUUID() + '.jalopy-state');
    fs.renameSync(pending, directory);
    return { directory, manifest };
  } catch (error) {
    for (const name of ['payload.pending', manifestName, databaseName]) {
      const file = path.join(pending, name);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(pending);
    throw error;
  }
}

module.exports = { initKey, seal, restore };
