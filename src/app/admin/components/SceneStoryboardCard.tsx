"use client";

import React from "react";
import {
    clamp,
    isCustomVideoScene,
    quantizeToFrame,
    rationalFromFloat,
    shouldShowSceneSubtitles,
    type ResolvedSceneFade,
    type SourceFrameIndex,
    type SubtitleSegment,
    type TimelineScene,
    type VideoDraft,
    type VideoKeyframe,
} from "@/types/news";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { isInteractiveTarget, stopEventPropagation, isSafeMediaUrl } from "../utils/domUtils";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { ClipOffsetTrimmer, HookGlyph } from "./ClipOffsetTrimmer";
import { FadePresetControl, SceneChecklistPopover } from "./SceneChecklistPopover";
import { SceneHeadingTimingPopover } from "./SceneHeadingTimingPopover";
import { SubtitleRowList } from "./SubtitleRowList";
import { CardTimelineScrubber } from "./CardTimelineScrubber";
import { useNativePopover } from "./EditorialTools";
import { ChecklistIcon, CloseIcon, EyeIcon, EyeOffIcon, UploadIcon } from "@/components/icons/TPEIcons";

const SceneMediaUrlInput: React.FC<{ value: string; sceneId: string; onCommit: (nextUrl: string | undefined) => void }> = ({ value, sceneId, onCommit }) => {
    const buffered = useBufferedInput({
        resetKey: `${sceneId}:${value}`,
        onCommit: (raw) => {
            const trimmed = raw.trim();
            if (trimmed && !isSafeMediaUrl(trimmed, true)) return;
            const nextUrl = trimmed || undefined;
            if ((nextUrl ?? "") !== value) onCommit(nextUrl);
        },
    });
    return (
        <input
            {...buffered.baseInputProps}
            inputMode="url"
            aria-label="Scene media override URL"
            placeholder="Paste clip/photo URL..."
            value={buffered.draftText ?? value}
            onFocus={(e) => buffered.handleFocus(e, value)}
            className="tpe-scene-broll-input"
        />
    );
};

const formatDurationDisplay = (sec: number): string =>
    Number.isFinite(sec) ? Number(sec.toFixed(2)).toString() : "0";

const SceneDurationInput: React.FC<{ value: number; maxDur: number; onCommit: (next: number) => void }> = ({ value, maxDur, onCommit }) => {
    const displayValue = formatDurationDisplay(value);
    const buffered = useBufferedInput({
        onCommit: (raw) => {
            const trimmed = raw.trim();
            if (trimmed === displayValue) return;
            const parsed = parseFloat(trimmed);
            if (Number.isFinite(parsed)) {
                const next = clamp(Math.round(parsed * 1000) / 1000, 2, maxDur);
                if (next !== value) onCommit(next);
            }
        },
    });
    return (
        <input
            {...buffered.baseInputProps}
            value={buffered.draftText ?? displayValue}
            aria-label="Scene duration in seconds"
            className="tpe-tabular-nums tpe-scene-dur-input"
            onFocus={(e) => buffered.handleFocus(e, displayValue)}
            title={`${displayValue !== String(value) ? `${value}s — ` : ""}Directly enter seconds for this angle (2–${maxDur}s)`}
        />
    );
};

interface SceneStoryboardCardProps {
    idx: number;
    scene: TimelineScene;
    sceneLabel: string;
    roleColor: string;
    carouselItemCount: number;
    canDelete: boolean;
    bounds?: { start: number; end: number };
    isSceneActive: boolean;
    isReHook: boolean;
    isSetup: boolean;
    hasReHook: boolean;
    reHookAnchored: boolean;
    hasVideo: boolean;
    videoDuration?: number;
    clipDuration?: number;
    frameStepSec?: number;
    sourceFrameIndex?: SourceFrameIndex;
    mediaStart?: number;
    loopAnchorStart?: number;
    audioPeaks?: readonly number[];
    hasSubtitles: boolean;
    globalShowSubtitles: boolean;
    keyframes?: VideoKeyframe[];
    localTime: number;
    currentMediaTime: number;
    getLiveMediaTime?: () => number;
    liveClock?: LivePlaybackClock;
    isPlaying: boolean;
    rf: ResolvedSceneFade;
    cardSubs: SubtitleSegment[];
    isSubsOpen: boolean;
    checklistDraft?: VideoDraft;
    canMoveUp?: boolean;
    canMoveDown?: boolean;
    canHide?: boolean;
    isUsedByHook?: boolean;
    hookSourceLabel?: string;
    onChecklistOpenChange?: (sceneId: string, open: boolean) => void;
    onSeekTo: (time: number) => void;
    onScrubStart?: () => void;
    onScrubMove?: (time: number) => void;
    onScrubEnd?: (finalTime: number) => void;
    onUpdateScene: (index: number, patch: Partial<TimelineScene>) => void;
    onDeleteScene: (index: number) => void;
    onToggleHide?: (index: number) => void;
    onMoveScene?: (index: number, direction: -1 | 1) => void;
    onSetOffset: (sceneIdx: number, nextOffset?: number, snapToStart?: boolean) => void;
    onSetSceneDuration: (sceneIdx: number, nextDuration: number, snapToEnd?: boolean) => void;
    onToggleSubs: (index: number) => void;
    onAddReHook: () => void;
    onJumpToReHook: () => void;
    onSceneMediaUpload: (index: number, file: File) => void;
    onUpdateSubtitleText: (id: string, text: string) => void;
    onRemoveSubtitle: (id: string) => void;
    onSeekSceneSubtitle: (index: number, mediaStart: number) => void;
}

const areSubArraysEqual = (a: SubtitleSegment[], b: SubtitleSegment[]): boolean => {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
};

const areFadesEqual = (a: ResolvedSceneFade, b: ResolvedSceneFade): boolean =>
    a.inEnabled === b.inEnabled
    && a.outEnabled === b.outEnabled
    && a.inPreset === b.inPreset
    && a.outPreset === b.outPreset
    && a.inMode === b.inMode
    && a.outMode === b.outMode
    && a.inDur === b.inDur
    && a.outDur === b.outDur
    && a.rawInDur === b.rawInDur
    && a.rawOutDur === b.rawOutDur;

/** Memoized individual scene card inside `TimelineStoryboard` to isolate edits to 1 card instead of N. */
export const SceneStoryboardCard: React.FC<SceneStoryboardCardProps> = React.memo(({
    idx,
    scene,
    sceneLabel,
    roleColor,
    carouselItemCount,
    canDelete,
    bounds,
    isSceneActive,
    isReHook,
    isSetup,
    hasReHook,
    reHookAnchored,
    hasVideo,
    videoDuration,
    clipDuration,
    frameStepSec,
    sourceFrameIndex,
    mediaStart,
    loopAnchorStart,
    audioPeaks,
    hasSubtitles,
    globalShowSubtitles,
    keyframes,
    localTime,
    currentMediaTime,
    getLiveMediaTime,
    liveClock,
    isPlaying,
    rf,
    cardSubs,
    isSubsOpen,
    checklistDraft,
    canMoveUp = false,
    canMoveDown = false,
    canHide = true,
    isUsedByHook = false,
    hookSourceLabel,
    onChecklistOpenChange,
    onSeekTo,
    onScrubStart,
    onScrubMove,
    onScrubEnd,
    onUpdateScene,
    onDeleteScene,
    onToggleHide,
    onMoveScene,
    onSetOffset,
    onSetSceneDuration,
    onToggleSubs,
    onAddReHook,
    onJumpToReHook,
    onSceneMediaUpload,
    onUpdateSubtitleText,
    onRemoveSubtitle,
    onSeekSceneSubtitle,
}) => {
    const checklistPop = useNativePopover();
    const mediaPop = useNativePopover();
    const handleCommitDuration = (nextDur: number) => onUpdateScene(idx, { duration: nextDur });
    const handleChecklistUpdate = (patch: Partial<TimelineScene>) => onUpdateScene(idx, patch);
    const handleSeekSub = (ms: number) => onSeekSceneSubtitle(idx, ms);

    const isCustomVid = isCustomVideoScene(scene);
    const isLinkedHook = Boolean(hookSourceLabel);
    const hasCardSubtitles = isCustomVid || isLinkedHook ? cardSubs.length > 0 : hasSubtitles;
    const cardCcOn = isLinkedHook
        ? (cardSubs.length > 0 && (scene.showSubtitles !== undefined ? scene.showSubtitles : globalShowSubtitles))
        : shouldShowSceneSubtitles(scene, globalShowSubtitles);
    const isVideoMode = (scene.mediaType || 'video') === 'video';
    const maxDur = Math.max(180, Math.ceil(videoDuration || 0));
    const checklistTitle = idx === 0
        ? "01. The Hook Retention Checklist"
        : (isReHook ? "02. Re-Hook Retention Checklist" : "03. The Story Retention Checklist");

    const rationalFps = frameStepSec && frameStepSec > 0 ? rationalFromFloat(1 / frameStepSec, 30) : undefined;
    const stepDuration = (delta: number) => {
        const raw = clamp(scene.duration + delta, 2, maxDur);
        const next = rationalFps ? clamp(quantizeToFrame(raw, rationalFps, sourceFrameIndex), 2, maxDur) : raw;
        if (next !== scene.duration) onUpdateScene(idx, { duration: next });
    };

    if (scene.hidden) {
        return (
            <div
                role="group"
                aria-roledescription="slide"
                aria-label={`${sceneLabel} (hidden), scene ${idx + 1} of ${carouselItemCount}`}
                className="tpe-storyboard-card tpe-storyboard-slide tpe-scene-card"
                data-active="false"
                data-hidden="true"
                style={{ "--role-color": roleColor } as React.CSSProperties}
            >
                <div className="tpe-row-between tpe-scene-card-row">
                    <div className="tpe-flex-row tpe-scene-card-head-left">
                        <span className="tpe-scene-card-label">{sceneLabel}</span>
                        <span className="tpe-scene-hidden-pill">HIDDEN</span>
                        {isUsedByHook && (
                            <span className="tpe-scene-hook-src-pill" title="Hidden from timeline, still supplying footage & captions to Hook">
                                HOOK SRC
                            </span>
                        )}
                        <span className="tpe-tabular-nums tpe-scene-hidden-dur">
                            {formatDurationDisplay(scene.duration)}s{scene.mediaName ? ` · ${scene.mediaName}` : ""}
                        </span>
                    </div>
                    <div className="tpe-flex-row tpe-rel tpe-scene-card-actions">
                        {onToggleHide && (
                            <button
                                type="button"
                                aria-pressed="true"
                                aria-label={`Show ${sceneLabel} in timeline`}
                                onClick={() => onToggleHide(idx)}
                                className="tpe-asset-btn tpe-icon-btn tpe-scene-vis-btn"
                                data-hidden="true"
                                title={`Show ${sceneLabel} in timeline`}
                            >
                                <EyeOffIcon />
                            </button>
                        )}
                        {canDelete && (
                            <button type="button" aria-label={`Delete ${sceneLabel} scene`} onClick={() => onDeleteScene(idx)} className="tpe-asset-btn tpe-asset-btn-danger tpe-icon-btn" title="Delete scene"><CloseIcon width={16} height={16} /></button>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div
            role="group"
            aria-roledescription="slide"
            aria-label={`${sceneLabel}, scene ${idx + 1} of ${carouselItemCount}`}
            aria-current={isSceneActive ? "step" : undefined}
            className="tpe-storyboard-card tpe-storyboard-slide tpe-scene-card"
            data-active={isSceneActive}
            onClick={(e) => {
                if (!bounds || isSceneActive || isInteractiveTarget(e.target)) return;
                onSeekTo(bounds.start);
            }}
            style={{ "--role-color": roleColor } as React.CSSProperties}
        >
            <div className="tpe-row-between tpe-scene-card-row">
                <div className="tpe-flex-row tpe-scene-card-head-left">
                    {!isSceneActive && bounds ? (
                        <button
                            type="button"
                            onClick={() => onSeekTo(bounds.start)}
                            className="tpe-scene-card-label"
                            aria-label={`Jump to ${sceneLabel}`}
                        >
                            {sceneLabel}
                        </button>
                    ) : (
                        <span className="tpe-scene-card-label">{sceneLabel}</span>
                    )}
                    {isSceneActive && <span className="tpe-scene-playing-pill">PLAYING</span>}
                    {hookSourceLabel && (
                        <span className="tpe-scene-hook-src-pill" title={`Pulling footage from ${hookSourceLabel}`}>
                            FROM {hookSourceLabel}
                        </span>
                    )}
                </div>

                <div className="tpe-flex-row tpe-rel tpe-scene-card-actions">
                    {(canMoveUp || canMoveDown) && onMoveScene && (
                        <div className="tpe-mode-cluster tpe-scene-reorder-cluster" role="group" aria-label={`Reorder ${sceneLabel}`}>
                            <button
                                type="button"
                                disabled={!canMoveUp}
                                aria-label={`Move ${sceneLabel} up`}
                                onClick={() => onMoveScene(idx, -1)}
                                className="tpe-mode-btn tpe-scene-reorder-btn"
                                title={canMoveUp ? `Move ${sceneLabel} earlier in timeline` : "Already first body card"}
                            >
                                ↑
                            </button>
                            <button
                                type="button"
                                disabled={!canMoveDown}
                                aria-label={`Move ${sceneLabel} down`}
                                onClick={() => onMoveScene(idx, 1)}
                                className="tpe-mode-btn tpe-scene-reorder-btn"
                                title={canMoveDown ? `Move ${sceneLabel} later in timeline` : "Already last card"}
                            >
                                ↓
                            </button>
                        </div>
                    )}
                    {(idx === 0 || isReHook || isSetup) && (
                        <>
                            <button
                                type="button"
                                popoverTarget={checklistPop.popoverId}
                                className="tpe-asset-btn tpe-icon-btn"
                                data-active={checklistPop.open}
                                aria-label={checklistTitle}
                                aria-expanded={checklistPop.open}
                                aria-haspopup="dialog"
                                style={checklistPop.triggerStyle}
                                title={checklistTitle}
                            >
                                <ChecklistIcon />
                            </button>
                            <div
                                id={checklistPop.popoverId}
                                popover="auto"
                                role="dialog"
                                aria-label={checklistTitle}
                                onClick={stopEventPropagation}
                                onToggle={(e) => {
                                    checklistPop.onToggle(e);
                                    onChecklistOpenChange?.(scene.id, e.newState === "open");
                                }}
                                data-anchor-pos="bottom-end"
                                className="tpe-popover-surface tpe-scene-checklist"
                                style={checklistPop.popoverStyle}
                            >
                                {checklistPop.open && checklistDraft && (
                                    <SceneChecklistPopover
                                        sceneMode={idx === 0 ? 'hook' : (isReHook ? 'rehook' : 'setup')}
                                        scene={scene}
                                        draft={checklistDraft}
                                        sceneBounds={bounds}
                                        onUpdateScene={handleChecklistUpdate}
                                    />
                                )}
                            </div>
                        </>
                    )}
                    {idx > 0 && (
                        <>
                            <button
                                type="button"
                                popoverTarget={mediaPop.popoverId}
                                className="tpe-asset-btn tpe-icon-btn"
                                data-active={Boolean(scene.mediaUrl) || mediaPop.open}
                                aria-label={scene.mediaUrl ? "Custom scene media attached — edit or revert" : "Override scene media (Upload or URL)"}
                                aria-expanded={mediaPop.open}
                                aria-haspopup="dialog"
                                style={mediaPop.triggerStyle}
                                title={scene.mediaUrl ? "Custom clip/photo attached — click to edit, mute, or revert" : "Override scene clip/photo (Upload or URL)"}
                            >
                                <UploadIcon width={12} height={12} />
                            </button>
                            <div
                                id={mediaPop.popoverId}
                                popover="auto"
                                role="dialog"
                                aria-label="Scene media override"
                                onClick={stopEventPropagation}
                                onKeyDown={stopEventPropagation}
                                onToggle={mediaPop.onToggle}
                                data-anchor-pos="bottom-end"
                                className="tpe-popover-surface tpe-scene-broll-popover"
                                style={mediaPop.popoverStyle}
                            >
                                <div className="tpe-row-between tpe-scene-broll-pop-head">
                                    <span className="tpe-scene-broll-tag" data-custom={Boolean(scene.mediaUrl)}>
                                        {scene.mediaUrl ? "CUSTOM MEDIA" : "MASTER CLIP"}
                                    </span>
                                    <div className="tpe-flex-row tpe-scene-broll-pop-actions">
                                        {isVideoMode && Boolean(scene.mediaUrl) && (
                                            <button
                                                type="button"
                                                aria-pressed={Boolean(scene.muteAudio)}
                                                onClick={() => onUpdateScene(idx, { muteAudio: !scene.muteAudio })}
                                                className="tpe-mode-btn tpe-scene-pill-btn"
                                                data-active={Boolean(scene.muteAudio)}
                                                title="Mute or unmute custom B-roll clip audio for this scene"
                                            >
                                                {scene.muteAudio ? "🔇 MUTED" : "🔊 AUDIO"}
                                            </button>
                                        )}
                                        {scene.mediaUrl && (
                                            <button
                                                type="button"
                                                aria-label="Revert to master clip"
                                                onClick={(e) => {
                                                    onUpdateScene(idx, { mediaUrl: undefined, mediaName: undefined, muteAudio: undefined, ...(hasVideo ? { mediaType: 'video' } : {}) });
                                                    (e.currentTarget.closest('[popover]') as HTMLElement | null)?.hidePopover?.();
                                                }}
                                                className="tpe-asset-btn tpe-asset-btn-danger tpe-icon-btn"
                                                data-size="xs"
                                                title="Revert to master clip"
                                            >
                                                ✕
                                            </button>
                                        )}
                                    </div>
                                </div>
                                <div className="tpe-flex-row tpe-scene-broll-bar" data-custom={Boolean(scene.mediaUrl)}>
                                    <SceneMediaUrlInput
                                        value={scene.mediaUrl || ''}
                                        sceneId={scene.id}
                                        onCommit={(nextUrl) => {
                                            const isImplicitImage = Boolean(nextUrl && (/^data:image\//i.test(nextUrl) || /\.(png|jpe?g|webp|gif|svg|avif)(?:[?#]|$)/i.test(nextUrl)));
                                            onUpdateScene(idx, {
                                                mediaUrl: nextUrl,
                                                mediaName: undefined,
                                                ...(isImplicitImage ? { mediaType: 'image' as const } : hasVideo && !nextUrl ? { mediaType: 'video' as const } : {}),
                                            });
                                        }}
                                    />
                                    <label className="tpe-upload-label tpe-scene-broll-upload" title="Upload custom video or photo for this angle">
                                        UPLOAD
                                        <input
                                            type="file"
                                            className="tpe-sr-only"
                                            accept="video/mp4,video/quicktime,video/webm,video/x-matroska,.mkv,image/png,image/jpeg,image/webp"
                                            onChange={(e) => {
                                                const f = e.target.files?.[0];
                                                if (f) {
                                                    onSceneMediaUpload(idx, f);
                                                    (e.currentTarget.closest('[popover]') as HTMLElement | null)?.hidePopover?.();
                                                }
                                                e.target.value = '';
                                            }}
                                        />
                                    </label>
                                </div>
                            </div>
                        </>
                    )}
                    <div className="tpe-mode-cluster tpe-scene-media-cluster" role="group" aria-label="Scene media mode">
                        <button type="button" aria-pressed={isVideoMode} className="tpe-mode-btn tpe-scene-media-btn" data-active={isVideoMode} onClick={() => { if (!isVideoMode) onUpdateScene(idx, { mediaType: 'video' }); }} title="Loop native video footage">🎬 VIDEO</button>
                        <button type="button" aria-pressed={!isVideoMode} className="tpe-mode-btn tpe-scene-media-btn" data-active={!isVideoMode} onClick={() => { if (isVideoMode) onUpdateScene(idx, { mediaType: 'image' }); }} title="Kinetic Ken Burns drift (100% to 104% continuous zoom)">🖼️ PHOTO</button>
                    </div>
                    {onToggleHide && (
                        <button
                            type="button"
                            disabled={!canHide}
                            aria-pressed="false"
                            aria-label={`Hide ${sceneLabel} from timeline`}
                            onClick={() => onToggleHide(idx)}
                            className="tpe-asset-btn tpe-icon-btn tpe-scene-vis-btn"
                            title={canHide ? `Hide ${sceneLabel} from timeline (keeps footage & hook links)` : "At least one scene must stay visible"}
                        >
                            <EyeIcon />
                        </button>
                    )}
                    {canDelete && (
                        <button type="button" aria-label={`Delete ${sceneLabel} scene`} onClick={() => onDeleteScene(idx)} className="tpe-asset-btn tpe-asset-btn-danger tpe-icon-btn" title="Delete scene"><CloseIcon width={16} height={16} /></button>
                    )}
                </div>
            </div>

            {/* Duration Timer & Actions */}
            <div className="tpe-row-between tpe-scene-card-row">
                <div className="tpe-flex-row tpe-scene-dur-group">
                    <button type="button" disabled={scene.duration <= 2} aria-label="Decrease duration 1s" onClick={() => stepDuration(-1)} className="tpe-asset-btn tpe-icon-btn tpe-scene-dur-step" title="Decrease 1s">-</button>
                    <div className="tpe-scene-dur-box">
                        <SceneDurationInput value={scene.duration} maxDur={maxDur} onCommit={handleCommitDuration} />
                        <span className="tpe-scene-dur-unit">s</span>
                    </div>
                    <button type="button" disabled={scene.duration >= maxDur} aria-label="Increase duration 1s" onClick={() => stepDuration(1)} className="tpe-asset-btn tpe-icon-btn tpe-scene-dur-step" title="Increase 1s">+</button>
                </div>
                <div className="tpe-flex-row tpe-scene-meta-actions">
                    {!isVideoMode && <span className="tpe-scene-kb-badge">KEN BURNS ✨</span>}
                    <SceneHeadingTimingPopover
                        scene={scene}
                        sceneLabel={sceneLabel}
                        isSceneActive={isSceneActive}
                        localTime={localTime}
                        sceneStart={bounds?.start}
                        liveClock={liveClock}
                        onUpdate={handleChecklistUpdate}
                    />
                    {Boolean(hasCardSubtitles && bounds) && (
                        <button
                            type="button"
                            aria-expanded={isSubsOpen}
                            className="tpe-mode-btn tpe-scene-pill-btn tpe-scene-cc-btn tpe-tabular-nums"
                            data-active={cardCcOn}
                            data-open={isSubsOpen || undefined}
                            onClick={() => onToggleSubs(idx)}
                            title={cardCcOn ? "Subtitles ON for this card — click to view or toggle" : "Subtitles OFF for this card — click to enable"}
                        >
                            {cardSubs.length > 0 ? `💬 CC (${cardSubs.length})` : "💬 CC"}
                        </button>
                    )}
                    {idx === 0 && (
                        hasReHook ? (
                            <button
                                type="button"
                                aria-label={reHookAnchored ? "Jump to anchored 02 Re-Hook scene" : "Jump to un-anchored 02 Re-Hook scene"}
                                className="tpe-mode-btn tpe-scene-rehook-link"
                                data-anchored={reHookAnchored}
                                onClick={onJumpToReHook}
                                title={reHookAnchored ? "Anchored to 02 Re-Hook (shared headline)" : "Un-anchored (02 Re-Hook uses its own headline)"}
                            >
                                <span className="tpe-scene-rehook-glyphs"><HookGlyph role="hook" /><HookGlyph role="rehook" className="tpe-scene-rehook-glyph-overlap" /></span>
                            </button>
                        ) : (
                            <button type="button" className="tpe-mode-btn tpe-scene-add-rehook" onClick={onAddReHook} title="Insert a 4s Re-Hook right after 01 The Hook">
                                + RE-HOOK
                            </button>
                        )
                    )}
                    {isReHook && (
                        <button type="button" aria-pressed={scene.shareHookText !== false} className="tpe-mode-btn tpe-scene-pill-btn" data-active={scene.shareHookText !== false} onClick={() => onUpdateScene(idx, { shareHookText: scene.shareHookText === false })} title="Anchor Hook: lock 01. The Hook's headline & subheading continuously across both hooks with zero flash">
                            ⚓ ANCHOR HOOK
                        </button>
                    )}
                </div>
            </div>

            {/* Scoped Angle Subtitles Tab */}
            {isSubsOpen && bounds && hasCardSubtitles && (
                <div onClick={stopEventPropagation} className="tpe-flex-col tpe-inset-box tpe-scene-subs-tray">
                    <div className="tpe-row-between tpe-scene-card-row">
                        <span className="tpe-kicker tpe-tabular-nums">CARD CAPTIONS ({cardSubs.length})</span>
                        <button
                            type="button"
                            aria-pressed={cardCcOn}
                            onClick={() => onUpdateScene(idx, { showSubtitles: !cardCcOn })}
                            className="tpe-mode-btn tpe-scene-subs-toggle"
                            data-active={cardCcOn}
                            title="Toggle closed captions only for this angle card"
                        >
                            CC: {cardCcOn ? "ON" : "OFF"}
                        </button>
                    </div>
                    {!cardCcOn ? (
                        <div className="tpe-hint" data-italic="true">Captions are OFF for this card — toggle CC: ON above to show {isCustomVid ? "this clip's" : "master"} subtitles.</div>
                    ) : cardSubs.length > 0 ? (
                        <SubtitleRowList
                            segments={cardSubs}
                            onUpdateText={onUpdateSubtitleText}
                            onRemoveSeg={onRemoveSubtitle}
                            onSeekMedia={handleSeekSub}
                        />
                    ) : (
                        <div className="tpe-hint" data-italic="true">No speech detected in this angle window.</div>
                    )}
                </div>
            )}

            {/* Scoped Per-Card Mini-Timeline Scrubber */}
            {bounds && (
                <CardTimelineScrubber
                    sceneLabel={sceneLabel}
                    start={bounds.start}
                    end={bounds.end}
                    duration={scene.duration}
                    localTime={localTime}
                    liveClock={liveClock}
                    fps={rationalFps}
                    isSceneActive={isSceneActive}
                    isPlaying={isPlaying}
                    keyframes={keyframes}
                    fadeInDur={rf.inDur}
                    fadeOutDur={rf.outDur}
                    audioPeaks={audioPeaks}
                    clipDuration={clipDuration ?? videoDuration}
                    mediaStart={mediaStart}
                    loopAnchorStart={loopAnchorStart}
                    isWaveformMuted={!isVideoMode || Boolean(scene.mediaUrl) || isLinkedHook || Boolean(scene.muteAudio)}
                    onSeek={onSeekTo}
                    onScrubStart={onScrubStart}
                    onScrubMove={onScrubMove}
                    onScrubEnd={onScrubEnd}
                />
            )}

            {/* Side-by-side Clip Start Trimmer & Fade Control (all scene cards) */}
            <div className="tpe-storyboard-controls-grid" data-single={!hasVideo}>
                {hasVideo && (
                    <ClipOffsetTrimmer
                        sceneIdx={idx}
                        mode={idx === 0 ? 'hook' : (isReHook ? 'rehook' : (isSetup ? 'setup' : 'angle'))}
                        clipStartOffset={scene.clipStartOffset}
                        mediaStart={mediaStart}
                        sceneDuration={scene.duration}
                        clipDuration={clipDuration ?? videoDuration}
                        maxDuration={maxDur}
                        frameStepSec={frameStepSec}
                        sourceFrameIndex={sourceFrameIndex}
                        currentMediaTime={currentMediaTime}
                        getLiveMediaTime={getLiveMediaTime}
                        isCardActive={isSceneActive}
                        onSetOffset={onSetOffset}
                        onSetSceneDuration={onSetSceneDuration}
                    />
                )}
                <FadePresetControl
                    sceneIdx={idx}
                    fadeInEnabled={rf.inEnabled}
                    fadeInPreset={rf.inPreset}
                    fadeInDuration={rf.rawInDur}
                    fadeOutEnabled={rf.outEnabled}
                    fadeOutPreset={rf.outPreset}
                    fadeOutDuration={rf.rawOutDur}
                    defaultSide={idx === 0 ? 'out' : 'in'}
                    inHint={rf.inMode === 'micro' ? 'ANCHOR HOOK' : '🎬 ACT BREAK'}
                    outHint={rf.outMode === 'micro' ? 'ANCHOR HOOK' : '🎬 ACT BREAK'}
                    isCardActive={isSceneActive}
                    onUpdate={onUpdateScene}
                />
            </div>
        </div>
    );
}, (prev, next) =>
    prev.idx === next.idx
    && prev.scene === next.scene
    && prev.sceneLabel === next.sceneLabel
    && prev.roleColor === next.roleColor
    && prev.carouselItemCount === next.carouselItemCount
    && prev.canDelete === next.canDelete
    && prev.bounds?.start === next.bounds?.start
    && prev.bounds?.end === next.bounds?.end
    && prev.isSceneActive === next.isSceneActive
    && prev.isReHook === next.isReHook
    && prev.isSetup === next.isSetup
    && prev.hasReHook === next.hasReHook
    && prev.reHookAnchored === next.reHookAnchored
    && prev.hasVideo === next.hasVideo
    && prev.videoDuration === next.videoDuration
    && prev.clipDuration === next.clipDuration
    && prev.frameStepSec === next.frameStepSec
    && prev.sourceFrameIndex === next.sourceFrameIndex
    && prev.mediaStart === next.mediaStart
    && prev.loopAnchorStart === next.loopAnchorStart
    && prev.audioPeaks === next.audioPeaks
    && prev.hasSubtitles === next.hasSubtitles
    && prev.globalShowSubtitles === next.globalShowSubtitles
    && prev.keyframes === next.keyframes
    && prev.localTime === next.localTime
    && (prev.currentMediaTime === next.currentMediaTime || (!prev.isSceneActive && !next.isSceneActive && prev.scene.clipStartOffset !== undefined && next.scene.clipStartOffset !== undefined))
    && prev.liveClock === next.liveClock
    && prev.isPlaying === next.isPlaying
    && prev.isSubsOpen === next.isSubsOpen
    && prev.checklistDraft === next.checklistDraft
    && prev.canMoveUp === next.canMoveUp
    && prev.canMoveDown === next.canMoveDown
    && prev.canHide === next.canHide
    && prev.isUsedByHook === next.isUsedByHook
    && prev.hookSourceLabel === next.hookSourceLabel
    && prev.onChecklistOpenChange === next.onChecklistOpenChange
    && areFadesEqual(prev.rf, next.rf)
    && areSubArraysEqual(prev.cardSubs, next.cardSubs)
    && prev.onSeekTo === next.onSeekTo
    && prev.onScrubStart === next.onScrubStart
    && prev.onScrubMove === next.onScrubMove
    && prev.onScrubEnd === next.onScrubEnd
    && prev.onUpdateScene === next.onUpdateScene
    && prev.onDeleteScene === next.onDeleteScene
    && prev.onToggleHide === next.onToggleHide
    && prev.onMoveScene === next.onMoveScene
    && prev.onSetOffset === next.onSetOffset
    && prev.onSetSceneDuration === next.onSetSceneDuration
    && prev.onToggleSubs === next.onToggleSubs
    && prev.onAddReHook === next.onAddReHook
    && prev.onJumpToReHook === next.onJumpToReHook
    && prev.onSceneMediaUpload === next.onSceneMediaUpload
    && prev.onUpdateSubtitleText === next.onUpdateSubtitleText
    && prev.onRemoveSubtitle === next.onRemoveSubtitle
    && prev.onSeekSceneSubtitle === next.onSeekSceneSubtitle
);
SceneStoryboardCard.displayName = "SceneStoryboardCard";
