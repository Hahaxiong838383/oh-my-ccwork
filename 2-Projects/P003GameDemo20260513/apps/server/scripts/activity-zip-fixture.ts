// Synthetic ZIPs only. Fixed DOS date (1980-01-01), UTF-8, optional JVM-style descriptor.
import { crc32, deflateRawSync } from 'node:zlib';

export type ZipMember = {
  name: string;
  body: string | Buffer;
  store?: boolean;
  mode?: number;
};

export function zipMembers(members: ZipMember[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, body, mode = 0o100644, store } of members) {
    const path = Buffer.from(name);
    const data = Buffer.from(body);
    const payload = store ? data : deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(store ? 0x800 : 0x808, 6);
    header.writeUInt16LE(store ? 0 : 8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt16LE(path.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(crc32(data), 4);
    descriptor.writeUInt32LE(payload.length, 8);
    descriptor.writeUInt32LE(data.length, 12);
    if (store) descriptor.copy(header, 14, 4);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4);
    descriptor.copy(record, 16, 4);
    record.writeUInt32LE(mode * 65536, 38);
    record.writeUInt32LE(offset, 42);
    local.push(header, path, payload);
    if (!store) local.push(descriptor);
    central.push(record, path);
    offset += header.length + path.length + payload.length + (store ? 0 : descriptor.length);
  }
  const directory = Buffer.concat(central);
  const trailer = Buffer.alloc(22);
  trailer.writeUInt32LE(0x06054b50);
  trailer.writeUInt16LE(members.length, 8);
  trailer.writeUInt16LE(members.length, 10);
  trailer.writeUInt32LE(directory.length, 12);
  trailer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, trailer]);
}

export function zipJson(filename: string, manifest: unknown): Buffer {
  return zipMembers([{ name: filename, body: JSON.stringify(manifest) }]);
}
