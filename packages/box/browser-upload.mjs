import { createHash } from "node:crypto";
import { constants, open } from "node:fs/promises";
import path from "node:path";
import { MAX_UPLOAD_BYTES } from "./preview.mjs";

export async function browserUpload(step) {
  const file = await open(step.source, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Choose a regular file to upload.");
    if (stat.size > MAX_UPLOAD_BYTES) throw new Error("Choose a file of 30 MB or less.");
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== buffer.length || createHash("sha256").update(buffer).digest("hex") !== step.sha256) {
      throw new Error("The file changed after it was checked. Check the file and try the upload again.");
    }
    return { name: path.basename(step.path), mimeType: step.mimeType, buffer };
  } finally {
    await file.close();
  }
}
