import type { VideoRef } from "nsh";
import { AudioPlayer, cleanup, effect, signal, Video, View } from "nsh";
import { Slider } from "nsh/base";
import { formatBytes } from "../../format";
import { t } from "../../i18n";
import {
  previewMediaAutoPlay,
  previewMediaLoop,
  previewMediaMuted,
} from "../../store";
import { Button, Icon, IconButton, Text } from "../../ui";

const MEDIA_RATES = [0.75, 1, 1.25, 1.5, 2] as const;

function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hrs = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

export function VideoPreviewBody(props: {
  path: string;
  name: string;
  fileUrl: string;
  onOpenExternal: () => void;
}) {
  let videoRef: VideoRef | undefined;
  const paused = signal(!previewMediaAutoPlay());
  const muted = signal(previewMediaMuted());
  const loop = signal(previewMediaLoop());
  const rateIdx = signal(1); // 1x
  const duration = signal(0);
  const currentTime = signal(0);
  const scrubbing = signal(false);
  const scrubTime = signal(0);
  const buffering = signal(false);
  const videoReady = signal(false);
  const videoSize = signal<{ width: number; height: number } | null>(null);
  const errorMsg = signal<string | null>(null);

  let anchorMediaTime = 0;
  let anchorWallMs = performance.now();
  let hasProgressAnchor = false;
  let hasLoadedCurrentSrc = false;
  let lastLiveSeekMs = 0;
  let rafId: number | undefined;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;

  const stopRaf = () => {
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
  };

  const clearReadyTimer = () => {
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
  };

  cleanup(() => {
    stopRaf();
    clearReadyTimer();
  });

  const resetAnchor = (mediaTime: number, armed = true) => {
    anchorMediaTime = mediaTime;
    anchorWallMs = performance.now();
    hasProgressAnchor = armed;
  };

  effect(() => {
    void props.fileUrl;
    stopRaf();
    clearReadyTimer();
    hasLoadedCurrentSrc = false;
    paused.set(!previewMediaAutoPlay());
    muted.set(previewMediaMuted());
    loop.set(previewMediaLoop());
    duration.set(0);
    currentTime.set(0);
    scrubbing.set(false);
    scrubTime.set(0);
    buffering.set(false);
    videoReady.set(false);
    videoSize.set(null);
    errorMsg.set(null);
    resetAnchor(0, false);
  });

  const rate = () => MEDIA_RATES[rateIdx()] ?? 1;
  const cycleRate = () => {
    // Pause interpolation briefly until the native player emits its first progress tick at the
    // new rate so the scrubber doesn't creep ahead while Windows Media Foundation re-clocks.
    hasProgressAnchor = false;
    rateIdx.update((i) => (i + 1) % MEDIA_RATES.length);
  };
  const clampTime = (seconds: number) => {
    const dur = duration();
    return Math.max(0, Math.min(dur > 0 ? dur : Math.max(0, seconds), seconds));
  };
  const seekTo = (seconds: number) => {
    const next = clampTime(seconds);
    if (next > 0 && !videoReady()) {
      clearReadyTimer();
      videoReady.set(true);
    }
    resetAnchor(next, hasProgressAnchor);
    currentTime.set(next);
    videoRef?.seek(next);
  };
  const skip = (delta: number) => seekTo(currentTime() + delta);
  const togglePlayPause = () => {
    if (paused() && duration() > 0 && currentTime() >= duration() - 0.25) {
      resetAnchor(0, true);
      currentTime.set(0);
      videoRef?.seek(0);
    } else {
      resetAnchor(currentTime(), hasProgressAnchor);
    }
    paused.update((p) => !p);
  };

  // Interpolate playback position at display refresh rate between native onProgress ticks
  // so the scrubber glides smoothly at 60fps instead of stepping every 250ms.
  effect(() => {
    const running = !paused() && !scrubbing() && !buffering() && duration() > 0 && !errorMsg();
    stopRaf();
    if (!running) return;
    const tick = () => {
      rafId = undefined;
      if (paused() || scrubbing() || buffering() || duration() <= 0) return;
      if (hasProgressAnchor) {
        const elapsedSec = Math.max(0, (performance.now() - anchorWallMs) / 1000) * rate();
        const projected = Math.min(duration(), anchorMediaTime + Math.min(elapsedSec, 0.35));
        if (projected > currentTime()) {
          currentTime.set(projected);
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  });

  const displayTime = () => (scrubbing() ? scrubTime() : currentTime());

  return (
    <View testID="video-preview" class="flex-1 min-h-0">
      <If
        when={errorMsg()}
        else={
          <View class="flex-1 min-h-0">
            <View
              testID="video-surface"
              class="relative flex-1 min-h-0 items-center justify-center bg-background"
            >
              <Video
                ref={(r) => (videoRef = r)}
                src={props.fileUrl}
                controls={false}
                paused={paused()}
                muted={muted()}
                repeat={loop()}
                rate={rate()}
                progressUpdateInterval={50}
                onLoad={(e) => {
                  hasLoadedCurrentSrc = true;
                  duration.set(Number.isFinite(e.duration) ? e.duration : 0);
                  if (e.size.width > 0 && e.size.height > 0) {
                    videoSize.set(e.size);
                  }
                  resetAnchor(0, true);
                  clearReadyTimer();
                  readyTimer = setTimeout(() => {
                    readyTimer = null;
                    videoReady.set(true);
                  }, 60);
                }}
                onBuffer={(e) => {
                  buffering.set(Boolean(e.isBuffering));
                  if (!e.isBuffering) {
                    resetAnchor(currentTime(), hasProgressAnchor);
                  }
                }}
                onProgress={(e) => {
                  if (!hasLoadedCurrentSrc) return;
                  if (Number.isFinite(e.duration) && e.duration > 0) duration.set(e.duration);
                  if (!Number.isFinite(e.currentTime)) return;
                  if (e.currentTime > 0 && !videoReady()) {
                    clearReadyTimer();
                    videoReady.set(true);
                  }
                  resetAnchor(e.currentTime, true);
                  if (scrubbing()) return;
                  // Keep monotonic forward progress across tiny interpolation lead (<120ms),
                  // while snapping immediately on real seeks, loops, or larger drift.
                  const cur = currentTime();
                  if (e.currentTime >= cur || cur - e.currentTime > 0.12) {
                    currentTime.set(e.currentTime);
                  }
                }}
                onEnd={() => {
                  if (!loop()) {
                    stopRaf();
                    const dur = duration();
                    if (dur > 0) {
                      resetAnchor(dur, true);
                      currentTime.set(dur);
                    }
                    paused.set(true);
                  } else {
                    resetAnchor(0, true);
                    currentTime.set(0);
                  }
                }}
                onError={(e) => {
                  stopRaf();
                  clearReadyTimer();
                  errorMsg.set(e.message || t("quickLook.videoUnsupported"));
                }}
                class={`size-full transition-opacity duration-150 ${
                  videoReady() ? "opacity-100" : "opacity-0"
                }`}
              />
              <View
                testID="video-click-overlay"
                onPress={togglePlayPause}
                class="absolute inset-0 items-center justify-center"
              >
                <If when={paused()}>
                  <View
                    testID="video-paused-overlay"
                    class="size-12 items-center justify-center rounded-full bg-black/55 shadow-md"
                  >
                    <Icon name="play-filled" size={22} tone="inverse" />
                  </View>
                </If>
              </View>
            </View>
            <View class="gap-1.5 border-t border-border bg-card px-4 pt-2 pb-2.5">
              <Slider
                testID="video-scrubber"
                accessibilityLabel={t("quickLook.playbackPosition")}
                value={displayTime()}
                min={0}
                max={Math.max(1, duration())}
                step={0}
                disabled={duration() <= 0}
                onChange={({ value }) => {
                  const v = clampTime(typeof value === "number" ? value : value[0]);
                  scrubbing.set(true);
                  scrubTime.set(v);
                  const now = performance.now();
                  if (now - lastLiveSeekMs >= 120) {
                    lastLiveSeekMs = now;
                    videoRef?.seek(v);
                  }
                }}
                onChangeEnd={({ value }) => {
                  const v = clampTime(typeof value === "number" ? value : value[0]);
                  scrubbing.set(false);
                  seekTo(v);
                }}
                trackClass="h-4 justify-center"
                indicatorClass="h-1 rounded-full bg-muted"
                rangeClass="rounded-full bg-primary"
                thumbClass="size-3 rounded-full border-2 border-primary bg-background shadow-xs"
              />
              <View class="flex-row items-center justify-between gap-3">
                <View class="flex-row items-center gap-1.5">
                  <IconButton
                    testID="video-toggle-play"
                    icon={paused() ? "play" : "pause"}
                    size="sm"
                    accessibilityLabel={paused() ? t("quickLook.playVideo") : t("quickLook.pauseVideo")}
                    tooltip={paused() ? t("quickLook.play") : t("quickLook.pause")}
                    onPress={togglePlayPause}
                  />
                  <IconButton
                    icon="rotate-ccw"
                    size="xs"
                    accessibilityLabel={t("quickLook.seekBack10")}
                    tooltip={t("quickLook.back10s")}
                    onPress={() => skip(-10)}
                  />
                  <IconButton
                    icon="rotate-cw"
                    size="xs"
                    accessibilityLabel={t("quickLook.seekForward10")}
                    tooltip={t("quickLook.forward10s")}
                    onPress={() => skip(10)}
                  />
                  <IconButton
                    icon={muted() ? "volume-x" : "volume-2"}
                    size="xs"
                    accessibilityLabel={muted() ? t("quickLook.unmute") : t("quickLook.mute")}
                    tooltip={muted() ? t("quickLook.unmute") : t("quickLook.mute")}
                    onPress={() => muted.update((m) => !m)}
                  />
                  <IconButton
                    icon="repeat"
                    size="xs"
                    accessibilityLabel={t("quickLook.toggleLoop")}
                    tooltip={loop() ? t("quickLook.loopOn") : t("quickLook.loopOff")}
                    selected={loop()}
                    onPress={() => loop.update((l) => !l)}
                  />
                  <Button
                    label={`${rate()}×`}
                    variant="ghost"
                    size="xs"
                    onPress={cycleRate}
                  />
                </View>
                <View class="flex-row items-center gap-3">
                  <If when={videoSize()}>
                    {(sz) => (
                      <Text class="text-xs text-muted-foreground tabular-nums">
                        {sz().width} × {sz().height}
                      </Text>
                    )}
                  </If>
                  <Text class="text-xs font-medium text-foreground tabular-nums">
                    {formatMediaTime(displayTime())} / {formatMediaTime(duration())}
                  </Text>
                </View>
              </View>
            </View>
          </View>
        }
      >
        {(err) => (
          <View class="flex-1 items-center justify-center gap-4 p-8">
            <View class="size-20 items-center justify-center rounded-2xl border border-border bg-card">
              <Icon name="film" size={40} tone="media" />
            </View>
            <View class="items-center gap-1">
              <Text class="text-sm font-semibold text-foreground">{props.name}</Text>
              <Text class="text-xs text-muted-foreground">{err()}</Text>
            </View>
            <Button
              label={t("common.openWithDefaultApp")}
              icon="external-link"
              variant="outline"
              size="sm"
              onPress={props.onOpenExternal}
            />
          </View>
        )}
      </If>
    </View>
  );
}

export function AudioPreviewBody(props: {
  path: string;
  name: string;
  size: number;
  kind: string;
  fileUrl: string;
  onOpenExternal: () => void;
}) {
  let player: AudioPlayer | null = null;
  const playing = signal(false);
  const duration = signal(0);
  const currentTime = signal(0);
  const volume = signal(0.85);
  const muted = signal(previewMediaMuted());
  const loop = signal(previewMediaLoop());
  const rateIdx = signal(1); // 1x
  const errorMsg = signal<string | null>(null);

  const disposePlayer = () => {
    if (!player) return;
    const p = player;
    player = null;
    try {
      p.pause();
      p.dispose();
    } catch {
      // Ignore already-disposed player
    }
  };

  cleanup(() => disposePlayer());

  effect(() => {
    const url = props.fileUrl;
    const autoPlay = previewMediaAutoPlay();
    const initMuted = previewMediaMuted();
    const initLoop = previewMediaLoop();
    disposePlayer();
    playing.set(false);
    muted.set(initMuted);
    loop.set(initLoop);
    duration.set(0);
    currentTime.set(0);
    errorMsg.set(null);
    if (!url) return;

    try {
      const next = new AudioPlayer(url, {
        volume: initMuted ? 0 : 0.85,
        rate: 1,
        loop: initLoop,
      });
      player = next;

      next.on("load", (e) => {
        if (player !== next) return;
        duration.set(Number.isFinite(e.duration) ? e.duration : 0);
      });
      next.on("progress", (e) => {
        if (player !== next) return;
        if (Number.isFinite(e.currentTime)) currentTime.set(e.currentTime);
        if (Number.isFinite(e.duration) && e.duration > 0) duration.set(e.duration);
      });
      next.on("end", () => {
        if (player !== next) return;
        playing.set(false);
      });
      next.on("error", (e) => {
        if (player !== next) return;
        playing.set(false);
        errorMsg.set(e.message || t("quickLook.audioError", { code: e.code }));
      });

      next.preload();
      if (autoPlay) {
        playing.set(true);
        void next.play().catch((err) => {
          if (player !== next) return;
          playing.set(false);
          errorMsg.set(err instanceof Error ? err.message : String(err));
        });
      }
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    }
  });

  const rate = () => MEDIA_RATES[rateIdx()] ?? 1;

  const togglePlay = () => {
    if (!player) return;
    if (playing()) {
      player.pause();
      playing.set(false);
    } else {
      if (duration() > 0 && currentTime() >= duration() - 0.1) {
        player.seek(0);
        currentTime.set(0);
      }
      playing.set(true);
      void player.play().catch((err) => {
        playing.set(false);
        errorMsg.set(err instanceof Error ? err.message : String(err));
      });
    }
  };

  const seekTo = (secs: number) => {
    const dur = duration();
    const clamped = Math.max(0, dur > 0 ? Math.min(dur, secs) : Math.max(0, secs));
    currentTime.set(clamped);
    try {
      player?.seek(clamped);
    } catch {
      // Ignore seek before ready
    }
  };

  const applyVolume = (nextVol: number) => {
    const clamped = Math.max(0, Math.min(1, nextVol));
    volume.set(clamped);
    muted.set(clamped === 0);
    if (player) player.volume = clamped;
  };

  const toggleMute = () => {
    const nextMuted = !muted();
    muted.set(nextMuted);
    if (player) player.volume = nextMuted ? 0 : volume();
  };

  const toggleLoop = () => {
    const nextLoop = !loop();
    loop.set(nextLoop);
    if (player) player.loop = nextLoop;
  };

  const cycleRate = () => {
    const nextIdx = (rateIdx() + 1) % MEDIA_RATES.length;
    rateIdx.set(nextIdx);
    if (player) player.rate = MEDIA_RATES[nextIdx];
  };

  return (
    <View testID="audio-preview" class="flex-1 items-center justify-center p-8">
      <View class="w-[520px] max-w-[94%] gap-6 rounded-2xl border border-border bg-card p-6 shadow-lg">
        {/* Track artwork & metadata */}
        <View class="flex-row items-center gap-4">
          <View
            class={`size-16 shrink-0 items-center justify-center rounded-2xl border ${
              playing() ? "border-primary/50 bg-primary/12" : "border-border bg-muted/60"
            }`}
          >
            <Icon name="music" size={30} tone={playing() ? "primary" : "media"} />
          </View>
          <View class="flex-1 min-w-0 gap-1">
            <Text class="truncate text-base font-semibold text-foreground">{props.name}</Text>
            <Text class="text-xs text-muted-foreground tabular-nums">
              {props.kind} • {formatBytes(props.size)}
              {duration() > 0 ? ` • ${formatMediaTime(duration())}` : ""}
            </Text>
          </View>
        </View>

        <If
          when={errorMsg()}
          else={
            <>
              {/* Scrubber bar */}
              <View class="gap-1.5">
                <Slider
                  accessibilityLabel={t("quickLook.playbackPosition")}
                  value={currentTime()}
                  min={0}
                  max={Math.max(1, duration())}
                  step={0.1}
                  disabled={duration() <= 0}
                  onChange={({ value }) => {
                    const v = typeof value === "number" ? value : value[0];
                    seekTo(v);
                  }}
                  trackClass="h-5 justify-center"
                  indicatorClass="h-1.5 rounded-full bg-muted"
                  rangeClass="rounded-full bg-primary"
                  thumbClass="size-3.5 rounded-full border-2 border-primary bg-background shadow-sm"
                />
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-muted-foreground tabular-nums">
                    {formatMediaTime(currentTime())}
                  </Text>
                  <Text class="text-xs text-muted-foreground tabular-nums">
                    {formatMediaTime(duration())}
                  </Text>
                </View>
              </View>

              {/* Transport controls */}
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-1">
                  <IconButton
                    icon="repeat"
                    size="sm"
                    accessibilityLabel={t("quickLook.loopAudio")}
                    tooltip={loop() ? t("quickLook.loopOn") : t("quickLook.loopOff")}
                    selected={loop()}
                    onPress={toggleLoop}
                  />
                  <Button
                    label={`${rate()}×`}
                    variant="ghost"
                    size="xs"
                    onPress={cycleRate}
                  />
                </View>

                <View class="flex-row items-center gap-2">
                  <IconButton
                    icon="rotate-ccw"
                    size="sm"
                    accessibilityLabel={t("quickLook.seekBack10")}
                    tooltip={t("quickLook.back10s")}
                    onPress={() => seekTo(currentTime() - 10)}
                  />
                  <Button
                    label={playing() ? t("quickLook.pause") : t("quickLook.play")}
                    icon={playing() ? "pause" : "play"}
                    variant="primary"
                    size="md"
                    testID="audio-play-toggle"
                    onPress={togglePlay}
                  />
                  <IconButton
                    icon="rotate-cw"
                    size="sm"
                    accessibilityLabel={t("quickLook.seekForward10")}
                    tooltip={t("quickLook.forward10s")}
                    onPress={() => seekTo(currentTime() + 10)}
                  />
                </View>

                <View class="w-28 flex-row items-center gap-1.5">
                  <IconButton
                    icon={muted() ? "volume-x" : "volume-2"}
                    size="xs"
                    accessibilityLabel={muted() ? t("quickLook.unmuteAudio") : t("quickLook.muteAudio")}
                    tooltip={muted() ? t("quickLook.unmute") : t("quickLook.mute")}
                    onPress={toggleMute}
                  />
                  <Slider
                    accessibilityLabel={t("quickLook.volume")}
                    value={muted() ? 0 : Math.round(volume() * 100)}
                    min={0}
                    max={100}
                    step={1}
                    onChange={({ value }) => {
                      const v = typeof value === "number" ? value : value[0];
                      applyVolume(v / 100);
                    }}
                    class="flex-1"
                    trackClass="h-5 justify-center"
                    indicatorClass="h-1.5 rounded-full bg-muted"
                    rangeClass="rounded-full bg-primary"
                    thumbClass="size-3 rounded-full border-2 border-primary bg-background"
                  />
                </View>
              </View>
            </>
          }
        >
          {(err) => (
            <View class="items-center gap-3 rounded-xl border border-border bg-background/60 p-4">
              <Text class="text-xs text-muted-foreground">{err()}</Text>
              <Button
                label="Open with default app"
                icon="external-link"
                variant="outline"
                size="sm"
                onPress={props.onOpenExternal}
              />
            </View>
          )}
        </If>
      </View>
    </View>
  );
}
