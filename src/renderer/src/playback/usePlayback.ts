import { audioStreams } from "../../../shared/media";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { MediaSource, Preferences } from "../../../shared/types";
import type { PlaybackSpeed } from "./speed";
import { rememberAudioSelection } from "./audioSelection";
import { PlaybackSeeker } from "./seeker";
import { AudioScrubber } from "./scrubber";
import { PlaybackController } from "./controller";
import { PlaybackClock } from "./clock";
import { PlayerFeedback, steppedVolume } from "./feedback";
import { afterIdle } from "../lib/prefetch";
import { VideoPlayer } from "./player";

export function usePlayback({
   source,
   preferences,
   setPreferences,
}: {
   source: MediaSource | null;
   preferences: Preferences;
   setPreferences: Dispatch<SetStateAction<Preferences>>;
}) {
   const [video] = useState(() => new VideoPlayer());
   useEffect(() => () => video.dispose(), [video]);
   const [speed, setSpeed] = useState<PlaybackSpeed>(1);
   /** Playing faster while the video or the play key is held. */
   const [boosted, setBoosted] = useState(false);
   const [muted, setMuted] = useState(false);
   const [playback] = useState(() => new PlaybackController(video));
   const playbackState = useSyncExternalStore(playback.subscribe, playback.get);
   const playing = playbackState.intent === "playing";
   const setPlaying = (value: boolean) => {
      if (value) {
         if (video.source?.id === playback.get().sourceId) playback.playing();
      } else if (playback.get().intent === "playing") playback.pause();
   };
   const playWhenReady = playbackState.intent === "requested";
   const [audioIndices, setAudioIndices] = useState<number[]>([]);
   const [clock] = useState(() => new PlaybackClock());
   const [seeker] = useState(
      () =>
         new PlaybackSeeker(
            clock,
            () => playback.pause(),
            () => playback.get().intent !== "paused"
         )
   );
   const pause = () => playback.pause();
   const [scrubber] = useState(() => new AudioScrubber());
   const [feedback] = useState(() => new PlayerFeedback());
   // Read from a ref, so steps faster than a render, like a held key, each build on the last.
   const level = useRef({ volume: preferences.volume, muted });
   level.current = { volume: preferences.volume, muted };
   const stepVolume = (direction: -1 | 1) => {
      const next = steppedVolume(level.current, direction);
      if (!next) return;
      level.current = next;
      setMuted(next.muted);
      setPreferences((current) => ({ ...current, volume: next.volume }));
      feedback.show({ kind: "volume", percent: next.muted ? 0 : Math.round(next.volume * 100) });
   };
   useEffect(() => {
      video.setAudioTracks(audioIndices);
   }, [video, audioIndices]);
   useEffect(() => {
      scrubber.configure(
         source && preferences.audioScrub && audioIndices.length > 0 ? (time) => window.desktop.scrubAudio(source.id, audioIndices, time) : null
      );
      let cancelIdle = () => {};
      const warm = () => {
         cancelIdle();
         if (video.readyState < 2 || !video.paused || video.seeking || !preferences.audioScrub) return;
         cancelIdle = afterIdle(() => {
            if (video.paused && !video.seeking) scrubber.prefetch(clock.get());
         });
      };
      const play = () => {
         cancelIdle();
         scrubber.suspend();
         void window.desktop.cancelScrub();
      };
      video.addEventListener("loadeddata", warm);
      video.addEventListener("pause", warm);
      video.addEventListener("play", play);
      warm();
      return () => {
         cancelIdle();
         video.removeEventListener("loadeddata", warm);
         video.removeEventListener("pause", warm);
         video.removeEventListener("play", play);
         scrubber.reset();
         void window.desktop.cancelScrub();
      };
   }, [source, audioIndices, preferences.audioScrub, scrubber, clock, video]);
   useEffect(() => {
      if (muted || preferences.volume <= 0) scrubber.stop();
   }, [muted, preferences.volume, scrubber]);
   useEffect(() => {
      const stop = () => scrubber.stop();
      window.addEventListener("blur", stop);
      return () => {
         window.removeEventListener("blur", stop);
         scrubber.dispose();
      };
   }, [scrubber]);
   const changeAudio = (indices: number[]) => {
      scrubber.reset();
      setAudioIndices(indices);
      if (source) setPreferences((current) => ({ ...current, playbackAudio: rememberAudioSelection(audioStreams(source), indices) }));
   };
   return {
      playing,
      pause,
      setPlaying,
      speed,
      setSpeed,
      boosted,
      setBoosted,
      muted,
      setMuted,
      playback,
      playbackState,
      playWhenReady,
      audioIndices,
      setAudioIndices,
      video,
      clock,
      getPreviewTime: () => clock.previewTime(video, seeker.pending),
      seeker,
      scrubber,
      feedback,
      stepVolume,
      changeAudio,
   };
}
