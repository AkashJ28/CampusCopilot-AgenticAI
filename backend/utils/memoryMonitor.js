const fs = require("fs");

const ONE_TB_BYTES = 1024 * 1024 * 1024 * 1024;

function readNumericFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw || raw === "max") return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > ONE_TB_BYTES) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function bytesToMb(bytes) {
  if (bytes === null || bytes === undefined) return null;
  return Number((bytes / (1024 * 1024)).toFixed(1));
}

/**
 * Reads Node RSS and Linux container cgroup memory usage/limits.
 * Falls back to null for cgroup fields on non-Linux dev environments.
 */
function getMemoryStats() {
  const nodeRssMb = bytesToMb(process.memoryUsage().rss);

  // cgroups v2 first, then cgroups v1
  const usedBytes =
    readNumericFile("/sys/fs/cgroup/memory.current") ??
    readNumericFile("/sys/fs/cgroup/memory/memory.usage_in_bytes");

  const limitBytes =
    readNumericFile("/sys/fs/cgroup/memory.max") ??
    readNumericFile("/sys/fs/cgroup/memory/memory.limit_in_bytes");

  return {
    nodeRssMb,
    containerUsedMb: bytesToMb(usedBytes),
    containerLimitMb: bytesToMb(limitBytes),
  };
}

module.exports = { getMemoryStats };
