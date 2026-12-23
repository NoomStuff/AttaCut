import { expect, it, vi } from "vitest";
import { sharedTask } from "./shared-work.ts";

it("runs once for everyone, and stops only after the last caller has left", async () => {
   vi.useFakeTimers();
   try {
      let stopped = false;
      const run = vi.fn((signal: AbortSignal) => new Promise<string>(() => signal.addEventListener("abort", () => (stopped = true))));
      const task = sharedTask(run);
      const [first, second] = [new AbortController(), new AbortController()];
      const waits = [first, second].map(({ signal }) => expect(task.join(signal)).rejects.toThrow());
      first.abort();
      await vi.advanceTimersByTimeAsync(1000);
      expect(stopped).toBe(false);
      second.abort();
      await vi.advanceTimersByTimeAsync(200);
      const returning = new AbortController();
      waits.push(expect(task.join(returning.signal)).rejects.toThrow());
      await vi.advanceTimersByTimeAsync(1000);
      expect(stopped).toBe(false);
      returning.abort();
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all(waits);
      expect(stopped).toBe(true);
      expect(task.failed).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
   } finally {
      vi.useRealTimers();
   }
});

it("keeps a result that arrives just after the last caller left", async () => {
   vi.useFakeTimers();
   try {
      let finish: (value: string) => void = () => {};
      const task = sharedTask(() => new Promise<string>((resolve) => (finish = resolve)));
      const caller = new AbortController();
      const wait = expect(task.join(caller.signal)).rejects.toThrow();
      caller.abort();
      await wait;
      finish("done");
      await vi.advanceTimersByTimeAsync(1000);
      expect(task.failed).toBe(false);
      expect(await task.join(new AbortController().signal)).toBe("done");
   } finally {
      vi.useRealTimers();
   }
});
