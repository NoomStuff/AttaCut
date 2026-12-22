import { useEffect, useState } from "react";
import type { MediaSource } from "../../../shared/types";
import { waveformResolution } from "../../../shared/media";
import type { VideoPlayer } from "../playback/player";
import { WaveformRenderer } from "./waveform-renderer";
import { afterIdle } from "./prefetch";
export type Waveform = WaveformRenderer;
/**
 * Finished waveforms by file and track selection. Fine peaks take 3 bytes per bucket, so the budget keeps a few hours of audio.
 */
const finished = new Map<string, { renderer: WaveformRenderer; buckets: number }>();
const finishedBuckets = 16_000_000;
function keepFinished(key: string, renderer: WaveformRenderer, buckets: number): void {
   finished.set(key, { renderer, buckets });
   let used = [...finished.values()].reduce((sum, entry) => sum + entry.buckets, 0);
   for (const [old, entry] of finished) {
      if (used <= finishedBuckets || old === key) break;
      finished.delete(old);
      entry.renderer.dispose();
      used -= entry.buckets;
   }
}

/** Min/max audio peaks for the timeline waveform. Decoding starts once the first frame shows and streams peak ranges as they finish. */
export function useWaveform({ source, audioIndices, video }: { source: MediaSource | null; audioIndices: number[]; video: VideoPlayer }): Waveform | null {
   const [waveformState, setWaveformState] = useState<{ signature: string; value: Waveform } | null>(null);
   const tracks = [...audioIndices].sort((a, b) => a - b).join(",");
   const signature = source && tracks && source.duration > 0 ? `${source.id}:${tracks}` : null;
   const selection = source && tracks ? JSON.stringify([source.path, source.size, source.modified, tracks]) : null;
   useEffect(() => {
      const setWaveform = (value: Waveform | null) => setWaveformState(value && signature ? { signature, value } : null);
      if (!signature || !selection || !source) {
         setWaveform(null);
         return;
      }
      const cached = finished.get(selection);
      if (cached) {
         finished.delete(selection);
         finished.set(selection, cached);
         setWaveform(cached.renderer);
         return;
      }
      setWaveform(null);
      const requestId = crypto.randomUUID();
      let cancelled = false;
      let started = false;
      let unsubscribe = () => {};
      let cancelIdle = () => {};
      let renderer: WaveformRenderer | null = null;
      // A finished renderer belongs to the cache, which disposes it.
      let kept = false;
      const read = async () => {
         if (cancelled || started) return;
         started = true;
         const rate = waveformResolution(source.duration);
         if (!rate) return;
         renderer = new WaveformRenderer(source.duration, () => {
            renderer?.dispose();
            unsubscribe();
            setWaveform(null);
            void window.desktop.cancelWaveform(requestId).catch(() => undefined);
         });
         setWaveform(renderer);
         const total = Math.ceil(source.duration * rate);
         let done = 0;
         let decoded: number | null = null;
         // The reply can overtake the last chunks, so listen until everything it counted has arrived.
         const finish = () => {
            if (cancelled || decoded === null || done < decoded) return;
            unsubscribe();
            if (done < total) return;
            renderer?.complete();
            if (renderer) keepFinished(selection, renderer, total);
            kept = true;
         };
         unsubscribe = window.desktop.onWaveformChunk((chunk) => {
            if (cancelled || chunk.sourceId !== source.id || chunk.requestId !== requestId) return;
            if (
               chunk.rate !== rate ||
               chunk.peaks.length % 3 !== 0 ||
               !Number.isInteger(chunk.offset) ||
               chunk.offset < 0 ||
               chunk.offset + chunk.peaks.length / 3 > total
            )
               return;
            if (chunk.priority) {
               renderer?.append(chunk.offset, chunk.peaks, { priority: true });
               return;
            }
            if (chunk.offset !== done) return;
            done = chunk.offset + chunk.peaks.length / 3;
            renderer?.append(chunk.offset, chunk.peaks, { instant: !!chunk.stored });
            finish();
         });
         try {
            const result = await window.desktop.waveformStart({ sourceId: source.id, requestId, streamIndices: tracks.split(",").map(Number) });
            if (cancelled) return;
            if (result?.rate !== rate) return unsubscribe();
            decoded = result.buckets;
            finish();
         } catch {
            unsubscribe();
            // A waveform is decoration: a failed decode leaves it partial without an error.
         }
      };
      // The first frame goes first; the waveform follows in the next idle slot.
      const ready = () => {
         if (video.readyState < 2 || video.source?.id !== source.id || started) return;
         cancelIdle();
         cancelIdle = afterIdle(() => void read(), 0);
      };
      video.addEventListener("loadeddata", ready);
      ready();
      return () => {
         cancelled = true;
         unsubscribe();
         cancelIdle();
         if (!kept) renderer?.dispose();
         video.removeEventListener("loadeddata", ready);
         if (started) void window.desktop.cancelWaveform(requestId).catch(() => undefined);
      };
   }, [source, signature, selection, tracks, video]);
   if (waveformState?.signature === signature) return waveformState.value;
   // The effect above runs a frame later, which would show the clips without their waveform.
   return (signature && selection && finished.get(selection)?.renderer) || null;
}
