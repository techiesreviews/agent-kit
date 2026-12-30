#!/usr/bin/env node
// Test-only wrapper around reviewCli injecting a synthetic healthy host snapshot in JS memory.
// Never shipped or called by production kit commands (which always read live host metrics).
import { reviewCli } from "../../review-run.mjs";

const gib = 1024 ** 3;
const snapshot = {
  platform: "linux",
  hostname: "ubulex-test",
  cpus: 16,
  load1: 1.5,
  memAvailableBytes: 20 * gib,
  pressureSomeAvg60: 0.01,
  pressureFullAvg60: 0,
  sliceAnonBytes: 1 * gib,
  sliceHigh: { kind: "bytes", bytes: 10 * gib },
  sliceMax: { kind: "bytes", bytes: 14 * gib },
  requireSlice: true,
  mounts: [
    { label: "project", path: "/project", availBytes: 500 * gib, totalInodes: 1_000_000, freeInodes: 500_000, memoryBacked: false },
    { label: "review output", path: "/project/.scratch/reviews", availBytes: 500 * gib, totalInodes: 1_000_000, freeInodes: 500_000, memoryBacked: false },
    { label: "/tmp", path: "/tmp", availBytes: 12 * gib, totalInodes: 1_000_000, freeInodes: 900_000, memoryBacked: true },
    { label: "/dev/shm", path: "/dev/shm", availBytes: 14 * gib, totalInodes: 3_000_000, freeInodes: 3_000_000, memoryBacked: true },
  ],
};

process.exitCode = await reviewCli(process.argv.slice(2), { snapshot });
