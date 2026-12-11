export type ZipInspection =
  | 'invalid_zip'
  | 'valid_with_js_entry'
  | 'valid_no_js_entry'
  | 'uninspected';

const EOCD_SIGNATURE = 0x06_05_4b_50;
const CD_ENTRY_SIGNATURE = 0x02_01_4b_50;
const EOCD_MIN_BYTES = 22;
const EOCD_MAX_COMMENT_BYTES = 65_535;
const CD_HEADER_BYTES = 46;
const ZIP64_U16_SENTINEL = 0xff_ff;
const ZIP64_U32_SENTINEL = 0xff_ff_ff_ff;
const MAX_CENTRAL_DIR_ENTRIES = 32_768;

const JS_ENTRY_NAMES = new Set(['index.mjs', 'index.js']);
const UTF8 = new TextDecoder('utf-8', { fatal: false });

type EocdOk = {
  readonly kind: 'ok';
  readonly totalEntries: number;
  readonly cdOffset: number;
  readonly cdEnd: number;
};

type EocdRead =
  | { readonly kind: 'invalid' }
  | { readonly kind: 'uninspected' }
  | EocdOk;

type CdEntry = {
  readonly nextCursor: number;
  readonly isJsEntry: boolean;
};

const findEocdOffset = (view: DataView, length: number): number => {
  const minOffset = Math.max(
    0,
    length - EOCD_MIN_BYTES - EOCD_MAX_COMMENT_BYTES,
  );

  for (let offset = length - EOCD_MIN_BYTES; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) {
      continue;
    }

    const commentLength = view.getUint16(offset + 20, true);

    if (offset + EOCD_MIN_BYTES + commentLength === length) {
      return offset;
    }
  }

  return -1;
};

const readEocd = (view: DataView, length: number): EocdRead => {
  if (length < EOCD_MIN_BYTES) {
    return { kind: 'invalid' };
  }

  const eocdOffset = findEocdOffset(view, length);

  if (eocdOffset < 0) {
    return { kind: 'invalid' };
  }

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const cdStartDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (
    diskNumber === ZIP64_U16_SENTINEL ||
    cdStartDisk === ZIP64_U16_SENTINEL ||
    entriesOnDisk === ZIP64_U16_SENTINEL ||
    totalEntries === ZIP64_U16_SENTINEL ||
    cdSize === ZIP64_U32_SENTINEL ||
    cdOffset === ZIP64_U32_SENTINEL
  ) {
    return { kind: 'uninspected' };
  }

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    entriesOnDisk !== totalEntries ||
    cdOffset + cdSize > eocdOffset
  ) {
    return { kind: 'invalid' };
  }

  if (totalEntries > MAX_CENTRAL_DIR_ENTRIES) {
    return { kind: 'uninspected' };
  }

  return { kind: 'ok', totalEntries, cdOffset, cdEnd: cdOffset + cdSize };
};

const readCentralDirectoryEntry = (
  archive: { readonly bytes: Uint8Array; readonly view: DataView },
  cursor: number,
  cdEnd: number,
): CdEntry | null => {
  if (
    cursor + CD_HEADER_BYTES > cdEnd ||
    archive.view.getUint32(cursor, true) !== CD_ENTRY_SIGNATURE
  ) {
    return null;
  }

  const nameLength = archive.view.getUint16(cursor + 28, true);
  const extraLength = archive.view.getUint16(cursor + 30, true);
  const commentLength = archive.view.getUint16(cursor + 32, true);
  const nameStart = cursor + CD_HEADER_BYTES;
  const nextCursor = nameStart + nameLength + extraLength + commentLength;

  if (nextCursor > cdEnd) {
    return null;
  }

  const rawName = UTF8.decode(
    archive.bytes.subarray(nameStart, nameStart + nameLength),
  );

  const normalized = rawName.startsWith('./') ? rawName.slice(2) : rawName;

  return { nextCursor, isJsEntry: JS_ENTRY_NAMES.has(normalized) };
};

const scanCentralDirectory = (
  bytes: Uint8Array,
  view: DataView,
  eocd: EocdOk,
): 'invalid_zip' | 'valid_with_js_entry' | 'valid_no_js_entry' => {
  const archive = { bytes, view };
  let cursor = eocd.cdOffset;
  let hasJsEntry = false;

  for (let i = 0; i < eocd.totalEntries; i++) {
    const entry = readCentralDirectoryEntry(archive, cursor, eocd.cdEnd);

    if (entry === null) {
      return 'invalid_zip';
    }

    if (entry.isJsEntry) {
      hasJsEntry = true;
    }

    cursor = entry.nextCursor;
  }

  if (cursor !== eocd.cdEnd) {
    return 'invalid_zip';
  }

  return hasJsEntry ? 'valid_with_js_entry' : 'valid_no_js_entry';
};

// Inspects only the ZIP central directory — never decompresses entry payloads
// (no zip-bomb risk) and never retains file names, source code, or env values.
export const inspectZipBytes = (bytes: Uint8Array): ZipInspection => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = readEocd(view, bytes.byteLength);

  if (eocd.kind === 'invalid') {
    return 'invalid_zip';
  }

  if (eocd.kind === 'uninspected') {
    return 'uninspected';
  }

  return scanCentralDirectory(bytes, view, eocd);
};
