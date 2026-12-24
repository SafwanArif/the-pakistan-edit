"use client";

import React from "react";
import { type VideoKeyframe, formatTimecode, clamp, getKeyframeParkTolerance, getSplitPrePostThreshold, type RationalFps } from "@/types/news";
import { KEYFRAME_PARK_TOLERANCE_SEC } from "@/utils/videoKeyframes";
import { isActivationKey, isPrimaryPointer } from "../utils/domUtils";

interface TimelineKeyframeDiamondProps {
    kf: VideoKeyframe;
    pct: number;
    displayTime: number;
    isAtPlayhead: boolean;
    variant?: 'split' | 'pre' | 'post';
    dimmed?: boolean;
    size?: number;
    zIndex?: number;
    jumpTime?: number;
    jumpSide?: 'pre' | 'post';
    onJump: (time: number, side?: 'pre' | 'post') => void;
}

/** Shared NLE keyframe diamond marker used by both card and master timeline scrubbers. */
const TimelineKeyframeDiamond: React.FC<TimelineKeyframeDiamondProps> = ({
    kf,
    pct,
    displayTime,
    isAtPlayhead,
    variant = 'split',
    dimmed = false,
    size = 7,
    zIndex = 2,
    jumpTime: explicitJumpTime,
    jumpSide,
    onJump,
}) => {
    const isCut = kf.easing === 'snap';
    const pre = isCut ? kf.pre : undefined;
    const jumpTime = explicitJumpTime ?? (variant === 'pre' && pre?.time !== undefined ? pre.time : kf.time);
    const title = variant === 'pre'
        ? `PRE Cut @ ${formatTimecode(displayTime)} • Zoom ${Math.round(pre?.zoom ?? kf.zoom)}% • Pan ${Math.round(pre?.posX ?? kf.posX)}%`
        : variant === 'post'
            ? `POST Cut @ ${formatTimecode(displayTime)} • Zoom ${Math.round(kf.zoom)}% • Pan ${Math.round(kf.posX)}%`
            : isCut
                ? `Cut Keyframe at ${formatTimecode(displayTime)}${pre ? ` • Pre${pre.time !== undefined && pre.time < kf.time ? ` @${formatTimecode(pre.time)}` : ''} ${Math.round(pre.zoom)}%/${Math.round(pre.posX)}% →` : ' • Hold →'} Post ${Math.round(kf.zoom)}%/${Math.round(kf.posX)}%`
                : `Keyframe at ${formatTimecode(displayTime)} • Zoom ${Math.round(kf.zoom)}% • Pan ${Math.round(kf.posX)}%`;

    const cssVariant = variant === 'split' && isCut ? 'split-cut' : variant;
    const safePct = Number.isFinite(pct) ? clamp(pct, 0, 100) : 0;

    return (
        <button
            type="button"
            onPointerDown={(e) => {
                if (!isPrimaryPointer(e)) return;
                e.stopPropagation();
                onJump(jumpTime, jumpSide);
            }}
            onKeyDown={(e) => {
                if (!isActivationKey(e.key)) return;
                e.preventDefault();
                e.stopPropagation();
                onJump(jumpTime, jumpSide);
            }}
            title={title}
            aria-label={title}
            className="tpe-kf-diamond"
            data-variant={cssVariant}
            data-active={isAtPlayhead}
            data-dimmed={dimmed}
            style={{ left: `${safePct}%`, width: `${size}px`, height: `${size}px`, zIndex }}
        />
    );
};

interface TimelineKeyframeTrackProps {
    keyframes: VideoKeyframe[];
    rangeStart: number;
    rangeDuration: number;
    currentTime: number;
    fps?: RationalFps;
    isPlaying?: boolean;
    size?: number;
    zIndex?: number;
    onJump: (time: number, side?: 'pre' | 'post') => void;
}

const isNearAt = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;

const getKeyframeEarliestTime = (kf: VideoKeyframe): number =>
    kf.easing === 'snap' && kf.pre?.time !== undefined ? Math.min(kf.time, kf.pre.time) : kf.time;

const isKeyframeInRange = (kf: VideoKeyframe, rangeStart: number, rangeEnd: number): boolean => {
    const earliest = getKeyframeEarliestTime(kf);
    return (earliest >= rangeStart && earliest <= rangeEnd) || (kf.time >= rangeStart && kf.time <= rangeEnd);
};

const isKeyframeFocusedAt = (kf: VideoKeyframe, currentTime: number, parkTol: number): boolean =>
    isNearAt(kf.time, currentTime, parkTol)
    || (kf.easing === 'snap' && kf.pre?.time !== undefined && Number.isFinite(kf.pre.time) && currentTime >= kf.pre.time - parkTol && currentTime <= kf.time + parkTol);

const getKeyframeFocusDistance = (kf: VideoKeyframe, currentTime: number): number => {
    const postDist = Math.abs(currentTime - kf.time);
    const preTime = kf.easing === 'snap' && kf.pre?.time !== undefined && Number.isFinite(kf.pre.time) ? kf.pre.time : undefined;
    if (preTime === undefined) return postDist;
    return Math.min(postDist, Math.abs(currentTime - preTime));
};

const findClosestFocusedKeyframe = (
    keyframes: readonly VideoKeyframe[],
    currentTime: number,
    parkTol: number
): VideoKeyframe | undefined => {
    let best: VideoKeyframe | undefined;
    let bestDist = Infinity;
    for (const kf of keyframes) {
        if (!isKeyframeFocusedAt(kf, currentTime, parkTol)) continue;
        const dist = getKeyframeFocusDistance(kf, currentTime);
        if (dist < bestDist) {
            best = kf;
            bestDist = dist;
        }
    }
    return best;
};

const getFocusedKeyframeKey = (
    keyframes: VideoKeyframe[],
    rangeStart: number,
    rangeDuration: number,
    currentTime: number,
    isPlaying = false,
    fps?: RationalFps
): string => {
    if (isPlaying) return "";
    const parkTol = fps ? getKeyframeParkTolerance(fps) : KEYFRAME_PARK_TOLERANCE_SEC;
    const safeDur = Number.isFinite(rangeDuration) ? Math.max(0.1, rangeDuration) : 0.1;
    const rangeEnd = rangeStart + safeDur;
    const kf = findClosestFocusedKeyframe(
        keyframes.filter((k) => isKeyframeInRange(k, rangeStart, rangeEnd)),
        currentTime,
        parkTol
    );
    if (!kf) return "";
    const atPost = isNearAt(currentTime, kf.time, parkTol) ? 1 : 0;
    const atPre = kf.easing === 'snap' && kf.pre?.time !== undefined && isNearAt(currentTime, kf.pre.time, parkTol) ? 1 : 0;
    return `${kf.id}:${atPre}:${atPost}`;
};

/** Renders keyframes with Focus Isolation, skipping 120Hz playback ticks when focus proximity is unchanged. */
export const TimelineKeyframeTrack: React.FC<TimelineKeyframeTrackProps> = React.memo(({
    keyframes,
    rangeStart,
    rangeDuration,
    currentTime,
    fps,
    isPlaying = false,
    size = 7,
    zIndex = 2,
    onJump,
}) => {
    const parkTol = fps ? getKeyframeParkTolerance(fps) : KEYFRAME_PARK_TOLERANCE_SEC;
    const splitThreshold = fps ? getSplitPrePostThreshold(fps) : 0.05;
    const safeDur = Number.isFinite(rangeDuration) ? Math.max(0.1, rangeDuration) : 0.1;
    const rangeEnd = rangeStart + safeDur;
    const toPct = (t: number) => Number.isFinite(t) ? clamp(((t - rangeStart) / safeDur) * 100, 0, 100) : 0;

    const visibleKeyframes = keyframes.filter((kf) => isKeyframeInRange(kf, rangeStart, rangeEnd));
    const focusedKf = isPlaying ? undefined : findClosestFocusedKeyframe(visibleKeyframes, currentTime, parkTol);

    return (
        <>
            {visibleKeyframes.map((kf) => {
                const isFocused = focusedKf?.id === kf.id;
                const isDimmed = Boolean(focusedKf && !isFocused);
                const preTime = kf.easing === 'snap' && kf.pre?.time !== undefined && Number.isFinite(kf.pre.time) ? kf.pre.time : undefined;
                const hasPairGap = isFocused && preTime !== undefined && kf.time - preTime >= splitThreshold;

                if (hasPairGap && preTime !== undefined) {
                    const prePct = toPct(preTime);
                    const postPct = toPct(kf.time);
                    return (
                        <React.Fragment key={kf.id}>
                            <div
                                aria-hidden="true"
                                className="tpe-kf-connector"
                                style={{ left: `${prePct}%`, width: `${Math.max(0, postPct - prePct)}%`, zIndex }}
                            />
                            <TimelineKeyframeDiamond
                                kf={kf}
                                variant="pre"
                                pct={prePct}
                                displayTime={Math.max(0, preTime - rangeStart)}
                                isAtPlayhead={isNearAt(currentTime, preTime, parkTol)}
                                size={size}
                                zIndex={zIndex + 1}
                                jumpTime={clamp(preTime, rangeStart, rangeEnd)}
                                jumpSide="pre"
                                onJump={onJump}
                            />
                            <TimelineKeyframeDiamond
                                kf={kf}
                                variant="post"
                                pct={postPct}
                                displayTime={Math.max(0, kf.time - rangeStart)}
                                isAtPlayhead={isNearAt(currentTime, kf.time, parkTol)}
                                size={size}
                                zIndex={zIndex + 1}
                                jumpTime={clamp(kf.time, rangeStart, rangeEnd)}
                                jumpSide="post"
                                onJump={onJump}
                            />
                        </React.Fragment>
                    );
                }

                const earliest = getKeyframeEarliestTime(kf);
                const splitPreTime = preTime;
                return (
                    <TimelineKeyframeDiamond
                        key={kf.id}
                        kf={kf}
                        variant="split"
                        dimmed={isDimmed}
                        pct={toPct(earliest)}
                        displayTime={Math.max(0, earliest - rangeStart)}
                        isAtPlayhead={isFocused}
                        size={size}
                        zIndex={isFocused ? zIndex + 1 : zIndex}
                        jumpTime={clamp(splitPreTime !== undefined ? earliest : kf.time, rangeStart, rangeEnd)}
                        jumpSide={splitPreTime !== undefined && splitPreTime < kf.time ? 'pre' : undefined}
                        onJump={onJump}
                    />
                );
            })}
        </>
    );
}, (prev, next) =>
    prev.keyframes === next.keyframes
    && prev.rangeStart === next.rangeStart
    && prev.rangeDuration === next.rangeDuration
    && Boolean(prev.isPlaying) === Boolean(next.isPlaying)
    && prev.size === next.size
    && prev.zIndex === next.zIndex
    && prev.onJump === next.onJump
    && prev.fps?.num === next.fps?.num
    && prev.fps?.den === next.fps?.den
    && getFocusedKeyframeKey(prev.keyframes, prev.rangeStart, prev.rangeDuration, prev.currentTime, Boolean(prev.isPlaying), prev.fps)
        === getFocusedKeyframeKey(next.keyframes, next.rangeStart, next.rangeDuration, next.currentTime, Boolean(next.isPlaying), next.fps)
);
TimelineKeyframeTrack.displayName = "TimelineKeyframeTrack";

interface TimelinePlayheadNeedleProps {
    pct: number;
    active: boolean;
    height: number;
    width?: number;
    zIndex?: number;
    railRef?: React.RefObject<HTMLDivElement | null>;
}

/** Shared slim vertical playhead needle positioned via 100%-width GPU translate3d rail (zero layout reflow). */
export const TimelinePlayheadNeedle: React.FC<TimelinePlayheadNeedleProps> = ({
    pct,
    active,
    height,
    width = 2,
    zIndex = 5,
    railRef,
}) => {
    const safePct = Number.isFinite(pct) ? clamp(pct, 0, 100) : 0;
    return (
        <div
            ref={railRef}
            aria-hidden="true"
            className="tpe-playhead-rail"
            data-active={active}
            style={{ transform: `translate3d(${safePct}%, 0, 0)`, zIndex }}
        >
            <div
                className="tpe-playhead-needle"
                data-active={active}
                style={{ width: `${width}px`, height: `${height}px` }}
            />
        </div>
    );
};
