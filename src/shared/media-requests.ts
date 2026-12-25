import { z } from "zod";
import { cropSchema } from "./editing";
export const frameRequestSchema = z.object({
   sourceId: z.string(),
   time: z.number().finite().nonnegative(),
   directory: z.string().min(1),
   name: z.string().min(1).max(240),
   format: z.enum(["png", "jpg"]),
   quality: z.number().min(1).max(100),
   crop: cropSchema.optional(),
});
export type FrameRequest = z.infer<typeof frameRequestSchema>;
export const scrubRequestSchema = z.object({
   sourceId: z.string(),
   streamIndices: z.array(z.number().int()).min(1),
   time: z.number().finite().nonnegative().default(0),
});
export const waveformRequestSchema = z.object({
   requestId: z.string().min(1).max(80),
   sourceId: z.string(),
   streamIndices: z.array(z.number().int()).min(1),
});
export type WaveformRequest = z.infer<typeof waveformRequestSchema>;
export const waveformCancelSchema = z.object({ requestId: z.string().min(1).max(80) });
