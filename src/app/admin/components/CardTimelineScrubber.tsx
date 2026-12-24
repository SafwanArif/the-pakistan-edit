"use client";

import React, { useRef } from "react";
import { type VideoKeyframe, formatTimecode, clamp, getSplitPrePostThreshold, type RationalFps, round1, round2 } from "@/types/news";
import { TimelineKeyframeTrack, TimelinePlayheadNeedle } from "./TimelineMarkers";
import { TimelineWaveformCanvas } from "./TimelineWaveformCanvas";
import { sampleSceneTimelineWaveform } from "../utils/waveformPeaks";
import { resolveSliderKeyValue, setTextFast } from "../utils/domUtils";
import { useLiveClockEffect, useTimelineTrackScrub } from "../hooks/useTimelinePrimitives";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";

interface CardTimelineScrubberProps {
    sceneLabel: string;
    start: number;
    end?: number;
    duration: number;
    localTime: number;
    liveClock?: LivePlaybackClock;
    fps?: RationalFps;
    isSceneActive: boolean;
    isPlaying?: boolean;
    keyframes?: VideoKeyframe[];
    fadeInDur?: number;
    fadeOutDur?: number;
    audioPeaks?: readonly number[];
    clipDuration?: number;
    mediaStart?: number;
    loopAnchorStart?: number;
    isWaveformMuted?: boolean;
    onSeek: (time: number, side?: 'pre' | 'post') => void;
    onScrubStart?: () => void;
    onScrubMove?: (time: number) => void;
    onScrubEnd?: (finalTime: number) => void;
}

/** Full-width per-card timeline scrubber with playhead, fade cues, keyframe diamonds, and 120Hz active timecode. */
export const CardTimelineScrubber: React.FC<CardTimelineScrubberProps> = ({
    sceneLabel, start, end, duration, localTime, liveClock, fps, isSceneActive,
    isPlaying = false, keyframes = [], fadeInDur = 0, fadeOutDur = 0, audioPeaks, clipDuration = 0, mediaStart = 0, loopAnchorStart = 0, isWaveformMuted = false, onSeek, onScrubStart, onScrubMove, onScrubEnd,
}) => {
    const trackRef = useRef<HTMLDivElement>(null);
    const fillRef = useRef<HTMLDivElement>(null);
    const needleRailRef = useRef<HTMLDivElement>(null);
    const timeLabelRef = useRef<HTMLSpanElement>(null);
    const lastClockRef = useRef({ pct: NaN, tenths: -1 });

    const safeStart = Number.isFinite(start) ? Math.max(0, start) : 0;
    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const resolvedEnd = end !== undefined && Number.isFinite(end) ? end : safeStart + safeDuration;
    const span = Math.max(0, resolvedEnd - safeStart);
    const maxT = Math.max(safeStart, resolvedEnd - (fps ? getSplitPrePostThreshold(fps) : 0.05));
    const safeLocalTime = Number.isFinite(localTime) ? clamp(localTime, 0, safeDuration) : 0;
    const currentTime = safeStart + safeLocalTime;
    const pct = safeDuration > 0 ? clamp((safeLocalTime / safeDuration) * 100, 0, 100) : 0;
    const durLabel = safeDuration.toFixed(1);

    const paintDom = (loc: number, throttle = false, force = false) => {
        const clampedLoc = clamp(loc, 0, safeDuration);
        const nextPct = safeDuration > 0 ? clamp((clampedLoc / safeDuration) * 100, 0, 100) : 0;
        const last = lastClockRef.current;
        if (force || !throttle || Number.isNaN(last.pct) || Math.abs(nextPct - last.pct) >= 0.02) {
            if (throttle) last.pct = nextPct;
            if (fillRef.current) fillRef.current.style.transform = `scaleX(${nextPct / 100})`;
            if (needleRailRef.current) needleRailRef.current.style.transform = `translate3d(${nextPct}%, 0, 0)`;
        }
        const tenths = Math.round(clampedLoc * 10);
        if (force || !throttle || tenths !== last.tenths) {
            if (throttle) last.tenths = tenths;
            setTextFast(timeLabelRef.current, `${formatTimecode(clampedLoc)} / ${durLabel}s`);
        }
    };

    const scrub = useTimelineTrackScrub({
        trackRef,
        computeSample: (clientX, rect) => {
            if (span <= 0) return null;
            const ratio = clamp((clientX - rect.left) / Math.max(1, rect.width), 0, 1);
            return { pct: ratio * 100, time: round2(clamp(safeStart + ratio * span, safeStart, maxT)) };
        },
        getFallbackTime: () => currentTime,
        onStart: onScrubStart,
        onMove: (sample) => {
            paintDom(sample.time - safeStart);
            if (onScrubMove) onScrubMove(sample.time);
            else onSeek(sample.time);
        },
        onEnd: (finalTime) => {
            if (onScrubEnd) onScrubEnd(finalTime);
            else onSeek(finalTime);
        },
    });

    useLiveClockEffect(
        isSceneActive && isPlaying && !scrub.isDragging && safeDuration > 0,
        liveClock,
        (frame, force) => paintDom(frame.time - safeStart, true, force),
        () => {
            lastClockRef.current = { pct: NaN, tenths: -1 };
            if (!scrub.isDragging) paintDom(safeLocalTime);
        }
    );

    const fadeInPct = safeDuration > 0 && fadeInDur > 0 ? clamp((fadeInDur / safeDuration) * 100, 3, 18) : 0;
    const fadeOutPct = safeDuration > 0 && fadeOutDur > 0 ? clamp((fadeOutDur / safeDuration) * 100, 3, 18) : 0;
    const handleJumpKeyframe = (t: number, side?: 'pre' | 'post') => onSeek(clamp(t, safeStart, resolvedEnd), side);

    return (
        <div className="tpe-card-scrubber" dir="ltr">
            <div className="tpe-card-scrubber-time-row">
                <span ref={timeLabelRef} className="tpe-tabular-nums tpe-card-scrubber-time" data-active={isSceneActive || scrub.isDragging}>
                    {`${formatTimecode(safeLocalTime)} / ${durLabel}s`}
                </span>
            </div>

            <div className="tpe-card-scrubber-track-wrap">
                <div
                    ref={trackRef}
                    className="tpe-scrubber tpe-card-scrubber-hit"
                    role="slider"
                    aria-label={`${sceneLabel} timeline scrubber`}
                    aria-orientation="horizontal"
                    draggable={false}
                    aria-valuemin={safeStart}
                    aria-valuemax={resolvedEnd}
                    aria-valuenow={round1(currentTime)}
                    aria-valuetext={`${formatTimecode(safeLocalTime)} of ${durLabel}s`}
                    tabIndex={0}
                    onKeyDown={(e) => {
                        const live = isSceneActive && isPlaying && liveClock ? clamp(liveClock.getTime(), safeStart, maxT) : currentTime;
                        const next = resolveSliderKeyValue(e, live, safeStart, maxT, 0.5, 2);
                        if (next === null) return;
                        e.preventDefault();
                        if (Math.abs(next - live) > 0.001) onSeek(next);
                    }}
                    {...scrub.handlers}
                    title={`Scrub inside ${sceneLabel} (${formatTimecode(safeStart)} – ${formatTimecode(resolvedEnd)})`}
                >
                    <div className="tpe-card-scrubber-rail">
                        {!isWaveformMuted && audioPeaks?.length && clipDuration > 0 ? (
                            <TimelineWaveformCanvas
                                peaks={audioPeaks}
                                waveformKey={`${clipDuration}:${mediaStart}:${safeDuration}:${loopAnchorStart}:${isWaveformMuted ? 1 : 0}`}
                                color="rgba(255, 255, 255, 0.24)"
                                sampleBars={(barCount) => sampleSceneTimelineWaveform(audioPeaks, clipDuration, mediaStart, safeDuration, barCount, isWaveformMuted, loopAnchorStart)}
                            />
                        ) : null}
                        {fadeInPct > 0 && <div className="tpe-card-scrubber-fade" data-side="left" style={{ inlineSize: `${fadeInPct}%` }} />}
                        {fadeOutPct > 0 && <div className="tpe-card-scrubber-fade" data-side="right" style={{ inlineSize: `${fadeOutPct}%` }} />}
                        <div
                            ref={fillRef}
                            className="tpe-card-scrubber-fill"
                            data-active={isSceneActive}
                            data-live={(isSceneActive && isPlaying) || scrub.isDragging}
                            style={{ transform: `scaleX(${pct / 100})` }}
                        />
                    </div>
                    <TimelinePlayheadNeedle railRef={needleRailRef} pct={pct} active={isSceneActive || scrub.isDragging} height={scrub.isDragging ? 13 : 11} zIndex={3} />
                </div>
                <TimelineKeyframeTrack keyframes={keyframes} rangeStart={safeStart} rangeDuration={span || safeDuration} currentTime={currentTime} fps={fps} isPlaying={isPlaying} onJump={handleJumpKeyframe} />
            </div>
        </div>
    );
};
