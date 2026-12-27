import { crc32 } from 'node:zlib';

export function awsEvent(type: string, body: object): Buffer {
  const headers = Buffer.concat(Object.entries({ ':event-type': type, ':message-type': 'event', ':content-type': 'application/json' }).flatMap(([name, value]) => {
    const field = Buffer.from(name), contents = Buffer.from(value), size = Buffer.alloc(3);
    size[0] = 7;
    size.writeUInt16BE(contents.length, 1);
    return [Buffer.from([field.length]), field, size, contents];
  }));
  const payload = Buffer.from(JSON.stringify(body)), frame = Buffer.alloc(12 + headers.length + payload.length + 4);
  frame.writeUInt32BE(frame.length, 0);
  frame.writeUInt32BE(headers.length, 4);
  frame.writeUInt32BE(crc32(frame.subarray(0, 8)), 8);
  headers.copy(frame, 12);
  payload.copy(frame, 12 + headers.length);
  frame.writeUInt32BE(crc32(frame.subarray(0, -4)), frame.length - 4);
  return frame;
}
