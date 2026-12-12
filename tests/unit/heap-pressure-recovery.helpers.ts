// Thin re-export so the test file reads top-down.
export {
  checkHeapPressureGuardWithRecovery,
  createHeapGuardState,
} from "../../open-sse/utils/heapPressure.ts";
import { formatHeapLine } from "../../open-sse/utils/heapMonitor.ts";

export function formatHeapLineForTest(): string {
  const mem = { heapUsed: 1432 * 1048576, heapTotal: 1710 * 1048576, rss: 512 * 1048576, external: 61 * 1048576, arrayBuffers: 22 * 1048576 } as NodeJS.MemoryUsage;
  return formatHeapLine(
    mem,
    [
      { space_name: "old_space", space_used_size: 1380 * 1048576 },
      { space_name: "large_object_space", space_used_size: 190 * 1048576 },
    ],
    4192 * 1048576
  );
}
