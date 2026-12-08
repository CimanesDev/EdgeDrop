'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const LIMIT = 100 * 1024 * 1024;
const CHUNK = 32 * 1024;
const validSize = (size) => Number.isSafeInteger(size) && size >= 0 && size <= LIMIT;
const validName = (name) => typeof name === 'string' && name.length > 0 && name.length <= 160 &&
  !/[<>:"/\\|?*\p{C}]/u.test(name) && !/^[ .]|[ .]$/.test(name) &&
  !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:\s*\.|$)/i.test(name);

class Storage {
  constructor(folder) {
    this.folder = folder;
  }

  async source(file) {
    const name = path.basename(file);
    if (!validName(name)) throw Error('Choose a local file with a supported filename.');
    if (!(await fs.lstat(file)).isFile()) throw Error('Choose a regular file.');
    const fd = await fs.open(file, 'r');
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || !validSize(stat.size)) throw Error('Choose a regular file up to 100 MiB.');
      return { fd, name, size: stat.size, offset: 0, hash: createHash('sha256') };
    } catch (error) {
      await fd.close();
      throw error;
    }
  }

  async read(tx) {
    const remaining = tx.size - tx.offset;
    if (!remaining) {
      const stat = await tx.fd.stat();
      if (stat.size !== tx.size) throw Error('The source file changed during transfer.');
      return { digest: tx.hash.digest('hex') };
    }
    const bytes = Buffer.allocUnsafe(Math.min(CHUNK, remaining));
    const { bytesRead } = await tx.fd.read(bytes, 0, bytes.length, tx.offset);
    if (!bytesRead) throw Error('The source file changed during transfer.');
    const chunk = bytes.subarray(0, bytesRead);
    tx.hash.update(chunk);
    tx.offset += bytesRead;
    return { chunk };
  }

  async receive(name, size) {
    if (!validName(name) || !validSize(size)) throw Error('Unsupported filename or file size.');
    await fs.mkdir(this.folder, { recursive: true });
    const temp = path.join(this.folder, `.${randomUUID()}.partial`);
    const fd = await fs.open(temp, 'wx');
    return { fd, temp, name, size, offset: 0, hash: createHash('sha256') };
  }

  async write(rx, bytes) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > CHUNK ||
        rx.offset + bytes.length > rx.size) throw Error('Unexpected file data.');
    let written = 0;
    while (written < bytes.length) {
      const result = await rx.fd.write(bytes, written, bytes.length - written, rx.offset + written);
      if (!result.bytesWritten) throw Error('Could not write the file.');
      written += result.bytesWritten;
    }
    rx.hash.update(bytes);
    rx.offset += written;
    return rx.offset;
  }

  async finish(rx, digest) {
    if (rx.offset !== rx.size || typeof digest !== 'string' ||
        rx.hash.digest('hex') !== digest) throw Error('File verification failed.');
    await rx.fd.sync();
    await rx.fd.close();
    if (process.platform === 'win32') {
      await fs.writeFile(`${rx.temp}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    }
    const ext = path.extname(rx.name);
    const stem = rx.name.slice(0, rx.name.length - ext.length);
    for (let n = 0; n < 1000; n++) {
      const candidate = path.join(this.folder, n ? `${stem} (${n})${ext}` : rx.name);
      try {
        await fs.link(rx.temp, candidate);
        return candidate;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    throw Error('Too many files with this name.');
  }

  async dispose(record) {
    try { await record?.fd.close(); } catch {}
    if (record?.temp) await fs.rm(record.temp, { force: true });
  }
}

module.exports = { Storage, validName, validSize, LIMIT, CHUNK };
