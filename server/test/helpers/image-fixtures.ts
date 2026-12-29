/** Image files with nothing but a header: enough for the type check and for reading their size. */

export function pngOf(width: number, height: number): Buffer {
    const size = Buffer.alloc(8);
    size.writeUInt32BE(width, 0);
    size.writeUInt32BE(height, 4);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from("IHDR"), size, Buffer.from([8, 6, 0, 0, 0, 0, 0, 0, 0])]);
}

/** A JPEG stored as width × height, with an EXIF orientation (6: shown turned by 90°). */
export function jpegOf(width: number, height: number, orientation: number): Buffer {
    const exif = Buffer.concat([
        Buffer.from("Exif\0\0"),
        Buffer.from("MM\0\x2a\0\0\0\x08", "latin1"),
        Buffer.from([0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]),
    ]);
    const segment = (marker: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
    const frame = Buffer.from([8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe1, exif), segment(0xc0, frame), Buffer.from([0xff, 0xd9])]);
}
