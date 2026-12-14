// Write beside the destination, then rename so readers see either the old file or the complete new file.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function writeAtomic(path, text) {
  const temporary = join(dirname(path), `.kit-save-${process.pid}-${randomUUID()}.tmp`);
  // Open before starting cleanup so a failed exclusive open cannot remove another writer's file.
  const fd = openSync(temporary, "wx");
  try {
    try { writeFileSync(fd, text); }
    catch (error) {
      try { closeSync(fd); } catch { /* Keep the write error. */ }
      throw error;
    }
    closeSync(fd);
    renameSync(temporary, path);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Keep the original error. */ }
    throw error;
  }
}
