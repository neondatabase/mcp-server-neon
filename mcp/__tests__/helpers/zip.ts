type ZipEntry = { readonly name: string; readonly content: string };

const encodeEntry = (entry: ZipEntry, offset: number) => {
  const nameBytes = Buffer.from(entry.name, 'utf8');
  const dataBytes = Buffer.from(entry.content, 'utf8');

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04_03_4b_50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt32LE(dataBytes.length, 18);
  localHeader.writeUInt32LE(dataBytes.length, 22);
  localHeader.writeUInt16LE(nameBytes.length, 26);

  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02_01_4b_50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt32LE(dataBytes.length, 20);
  cdHeader.writeUInt32LE(dataBytes.length, 24);
  cdHeader.writeUInt16LE(nameBytes.length, 28);
  cdHeader.writeUInt32LE(offset, 42);

  return {
    local: Buffer.concat([localHeader, nameBytes, dataBytes]),
    cd: Buffer.concat([cdHeader, nameBytes]),
  };
};

/** Builds an uncompressed (STORE) ZIP buffer with exact EOCD and Central Directory headers. */
export const buildZip = (
  entries: readonly ZipEntry[],
  comment = '',
): Buffer => {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const encoded = encodeEntry(entry, offset);

    localParts.push(encoded.local);
    cdParts.push(encoded.cd);
    offset += encoded.local.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const commentBytes = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06_05_4b_50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBytes.length, 20);

  return Buffer.concat([...localParts, cdBuffer, eocd, commentBytes]);
};
