import { expect, it } from "vitest";
import { TimelineMotion } from "./timelineMotion";

const same = <T>(view: T) => view;

it("keeps up with a pointer that keeps moving, also during playback", () => {
   for (const playing of [false, true]) {
      const motion = new TimelineMotion({ start: 0, length: 10 });
      let start = 0;
      for (let now = 0; now < 480; now += 16) {
         start += 0.1;
         motion.retarget({ start, length: 10 }, now, { playing, follow: true });
         motion.frame(now + 16, same);
      }
      expect(start - motion.value.start).toBeLessThan(0.15);
      for (let now = 480; now < 800; now += 16) motion.frame(now, same);
      expect(motion.value.start).toBe(start);
      expect(motion.active).toBe(false);
   }
});

it("eases a single jump over 240 ms", () => {
   const motion = new TimelineMotion({ start: 0, length: 10 });
   motion.retarget({ start: 8, length: 10 }, 0);
   expect(motion.frame(120, same).start).toBeCloseTo(7);
   expect(motion.frame(240, same).start).toBe(8);
   expect(motion.active).toBe(false);
});
