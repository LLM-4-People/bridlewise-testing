/**
 * Temporary append-only storage for JavaScript strings. UTF-16LE preserves
 * individual code units, including lone surrogates. One exact eight-byte end
 * offset per entry indexes the file, and the write buffer has a fixed size.
 */
import { closeSync, existsSync, ftruncateSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { admitPrivateStorageFile } from "../../filesystem/temporary-root.ts";
import { PRIVATE_STATE_FILE_MODE } from "../../filesystem/private-state.ts";
import { HarnessError, InputError } from "../../kernel/errors.ts";
import { bestEffort } from "../../shared/best-effort.ts";

const WRITE_BUFFER_BYTES = 4 * 1024 * 1024;
const CODE_UNIT_BYTES = 2;

/** Byte ranges for contiguous UTF-16 entries. Publish a range only after its append succeeds. */
export class ContentOffsets {
  private ends: Float64Array;
  private count = 0;
  private appending = false;

  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new InputError("ContentStore: capacity must be a positive safe integer");
    this.ends = new Float64Array(capacity);
  }

  ensureCapacity(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) throw new InputError("ContentStore: capacity must be a nonnegative safe integer");
    if (n <= this.ends.length) return;
    const ends = new Float64Array(Math.max(n, this.ends.length * 2));
    ends.set(this.ends);
    this.ends = ends;
  }

  append(codeUnits: number, write: (start: number, byteLength: number) => void): number {
    if (this.appending) throw new InputError("ContentStore: append already in progress");
    const start = this.byteLength;
    const byteLength = codeUnits * CODE_UNIT_BYTES;
    const end = start + byteLength;
    if (!Number.isSafeInteger(codeUnits) || codeUnits < 0 || !Number.isSafeInteger(end)) {
      throw new InputError("ContentStore: content range exceeds exact file positions");
    }
    const id = this.count;
    this.ensureCapacity(id + 1);
    this.appending = true;
    try {
      write(start, byteLength);
    } finally {
      this.appending = false;
    }
    this.ends[id] = end;
    this.count += 1;
    return id;
  }

  range(id: number): readonly [number, number] {
    if (!Number.isSafeInteger(id) || id < 0 || id >= this.count) throw new InputError(`ContentStore: id ${id} out of range`);
    return [id === 0 ? 0 : this.ends[id - 1]!, this.ends[id]!];
  }

  get size(): number { return this.count; }

  get byteLength(): number { return this.count === 0 ? 0 : this.ends[this.count - 1]!; }
}

export class ContentStore {
  private readonly path: string;
  private readonly offsets: ContentOffsets;
  private readonly writeBuffer = Buffer.allocUnsafe(WRITE_BUFFER_BYTES);
  private fd: number | undefined;
  private buffered = 0;
  private rollbackFailed = false;
  private destroyed = false;

  constructor(path: string, maxEntries: number) {
    this.offsets = new ContentOffsets(maxEntries);
    this.path = admitPrivateStorageFile(path);
    if (existsSync(this.path)) unlinkSync(this.path);
    this.fd = openSync(this.path, "w+", PRIVATE_STATE_FILE_MODE);
  }

  private descriptor(): number {
    if (this.fd === undefined || this.rollbackFailed) throw new HarnessError("ContentStore is unavailable", "content_store_unavailable");
    return this.fd;
  }

  /** Native descriptor effects of this store. Test subclasses can drive short I/O without altering process-wide filesystem behavior. */
  protected transferChunk(operation: "read" | "write", fd: number, bytes: Buffer, offset: number, length: number, position: number): number {
    return operation === "read"
      ? readSync(fd, bytes, offset, length, position)
      : writeSync(fd, bytes, offset, length, position);
  }

  protected rollBackAppend(fd: number, end: number): void {
    ftruncateSync(fd, end);
  }

  /** Positional operations may return fewer bytes than requested. Complete the range before decoding or acknowledging it. */
  private transferExactly(operation: "read" | "write", fd: number, bytes: Buffer, length: number, position: number): void {
    let offset = 0;
    while (offset < length) {
      const remaining = length - offset;
      const count = this.transferChunk(operation, fd, bytes, offset, remaining, position + offset);
      if (!Number.isSafeInteger(count) || count <= 0 || count > remaining) {
        throw new HarnessError("ContentStore: incomplete file transfer", "content_store_incomplete_io");
      }
      offset += count;
    }
  }

  ensureCapacity(n: number): void { this.offsets.ensureCapacity(n); }

  add(content: string): number {
    const fd = this.descriptor();
    return this.offsets.append(content.length, (start, byteLength) => {
      if (byteLength > this.writeBuffer.length - this.buffered) this.flush();
      if (byteLength <= this.writeBuffer.length) {
        this.buffered += this.writeBuffer.write(content, this.buffered, byteLength, "utf16le");
        return;
      }
      // Older entries now end on disk at start. Encode directly into the
      // reusable buffer, so a large append never needs a second full payload.
      try {
        const unitsPerBlock = this.writeBuffer.length / CODE_UNIT_BYTES;
        for (let unit = 0; unit < content.length; unit += unitsPerBlock) {
          const part = content.slice(unit, unit + unitsPerBlock);
          const bytes = this.writeBuffer.write(part, 0, "utf16le");
          this.transferExactly("write", fd, this.writeBuffer, bytes, start + unit * CODE_UNIT_BYTES);
        }
      } catch (error) {
        try {
          this.rollBackAppend(fd, start);
        } catch (rollbackError) {
          this.rollbackFailed = true;
          throw new AggregateError([error, rollbackError], "ContentStore: cannot roll back an incomplete append");
        }
        throw error;
      }
    });
  }

  get(id: number): string {
    const fd = this.descriptor();
    const [start, end] = this.offsets.range(id);
    const bufferedStart = this.fileSize - this.buffered;
    if (start >= bufferedStart) return this.writeBuffer.toString("utf16le", start - bufferedStart, end - bufferedStart);
    const bytes = Buffer.alloc(end - start);
    this.transferExactly("read", fd, bytes, bytes.length, start);
    return bytes.toString("utf16le");
  }

  includes(id: number, needle: string): boolean { return this.get(id).includes(needle); }

  flush(): void {
    const fd = this.descriptor();
    // Keep the earlier acknowledged buffer intact on failure. A retry writes
    // the same logical bytes at the same positions.
    this.transferExactly("write", fd, this.writeBuffer, this.buffered, this.fileSize - this.buffered);
    this.buffered = 0;
  }

  get size(): number { return this.offsets.size; }

  /** Logical byte length, equal to the file's size after a successful flush. */
  get fileSize(): number { return this.offsets.byteLength; }

  close(): void {
    if (this.fd === undefined) return;
    const fd = this.fd;
    try {
      if (!this.rollbackFailed) this.flush();
    } finally {
      if (this.rollbackFailed) { closeSync(fd); this.fd = undefined; }
    }
    if (this.fd !== undefined) { closeSync(fd); this.fd = undefined; }
  }

  destroy(): void {
    if (this.destroyed) return;
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      bestEffort(() => closeSync(fd));
    }
    bestEffort(() => unlinkSync(this.path));
    this.destroyed = true;
  }
}
