import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseJsonlTolerant } from "../src/pi/session-persistence.ts";
import { EventsJsonlTailer } from "../src/skydive/events-tail.ts";

test("EventsJsonlTailer reads incrementally across partial UTF-8 lines and truncation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "asd-tail-"));
  const filePath = path.join(dir, "events.jsonl");
  const seen: Array<Record<string, unknown>> = [];
  try {
    const tailer = new EventsJsonlTailer({
      filePath,
      onEvent: (ev) => seen.push(ev),
    });

    await writeFile(filePath, '{"event_type":"run_start"}\r\n{"event_type":"tick","msg":"你好', "utf8");
    const first = await tailer.drain();
    assert.equal(first.length, 1);
    assert.equal(first[0]?.event_type, "run_start");

    await appendFile(filePath, '世界"}\n', "utf8");
    const second = await tailer.drain();
    assert.equal(second.length, 1);
    assert.equal(second[0]?.msg, "你好世界");

    await writeFile(filePath, '{"event_type":"run_done","ok":true}', "utf8");
    const truncatedFlushed = await tailer.drain({ flushRemainder: true });
    assert.equal(truncatedFlushed.length, 1);
    assert.equal(truncatedFlushed[0]?.event_type, "run_done");
    assert.equal(seen.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseJsonlTolerant skips truncated trailing half-line after crash", () => {
  const parsed = parseJsonlTolerant('{"id":1}\n{"id":2}\n{"id":3,"trunc');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.hadTruncatedTail, true);
  assert.equal(parsed.skippedMalformedLines, 0);
});
