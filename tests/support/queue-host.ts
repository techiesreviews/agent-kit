import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Only test processes import this file. The queue reads its normal Linux files.
export function queueHost(root: string) {
  const probe = join(root, "room.mjs");
  writeFileSync(probe, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      // Only the timed command sees the memory kill. Its parent must use the saved marker.
      if (path === process.env.KIT_BG_MEMORY_EVENTS && process.argv[2] === "--wrapper") return "oom_kill 0";
      if (path === "/proc/loadavg") return "1.0 0 0 1/100 10";
      if (path === "/proc/meminfo") return "MemAvailable: 31457280 kB";
      if (path === "/proc/pressure/memory") return "some avg10=0 avg60=0 avg300=0\\nfull avg10=0 avg60=0 avg300=0";
      if (String(path).endsWith("/app-kitjobs.slice/memory.stat")) return "anon 0";
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `);
  return "--import=" + probe;
}
