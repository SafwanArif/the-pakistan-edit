"use client";

import React, { useRef, useState } from "react";
import {
    type VideoDraft,
    type StarSpinCue,
    type StarSpinMode,
    type StarSequenceMode,
    type StarHoldFeel,
    DEFAULT_STAR_CUES,
    formatTimecode,
    getSceneRoleLabel,
    getTimelineStructure,
    round2,
} from "@/types/news";
import { generateShortId } from "@/utils/idUtils";
import type { LivePlaybackClock } from "../utils/livePlaybackClock";
import { setTextFast } from "../utils/domUtils";
import { useLiveClockEffect } from "../hooks/useTimelinePrimitives";
import { ChevronLeftIcon, ChevronRightIcon } from "@/components/icons/TPEIcons";
import { ScrubPillSlider } from "./ScrubPillSlider";
import { SnapCap, useLiveLetterbox } from "./FramingToolbarPrimitives";

interface MotionControlDeckProps {
    draft: VideoDraft;
    activeDisplayTime: number;
    isPlaying?: boolean;
    isLetterboxActive?: boolean;
    liveClock?: LivePlaybackClock;
    storyStart: number;
    onUpdateDraft: (draft: VideoDraft) => void;
    onSeekTo: (time: number) => void;
    onPreviewStar: () => void;
    onPreviewSheen: () => void;
    onJumpCue: (dir: 'prev' | 'next') => void;
}

type MotionAssetTab = 'logo' | 'wordmark' | 'text' | 'progress';

const ASSET_TABS: readonly { id: MotionAssetTab; label: string; title: string }[] = [
    { id: 'logo', label: 'LOGO', title: 'Configure P. logo spin cues and star motion' },
    { id: 'wordmark', label: 'WORDMARK', title: 'Toggle initial 0.6s PAKISTAN / EDIT wordmark wipe reveal' },
    { id: 'text', label: 'TEXT FX', title: 'Toggle kinetic headline slide-in and // slash pulse' },
    { id: 'progress', label: 'PROGRESS', title: 'Toggle gold timeline progress bar on preview and export' },
];

const SPIN_MODES: { mode: StarSpinMode; val: number; label: string; title: string }[] = [
    { mode: 'ccw', val: 0, label: 'CCW', title: 'Anti-clockwise spin (default Pakistan Flag emblem flow)' },
    { mode: 'flag-tilt', val: 1, label: 'TILT', title: 'Clockwise Pakistan Flag tilt spin' },
    { mode: 'cw-1x', val: 2, label: '1× CW', title: 'Classic clockwise spin' },
    { mode: 'cw-2x', val: 3, label: '2× FAST', title: 'Energetic double-spin' },
];
const SEQUENCE_MODES: { mode: StarSequenceMode; val: number; label: string; title: string }[] = [
    { mode: 'star-crescent', val: 0, label: '★ → ☾', title: 'Full Pakistan Flag emblem cycle: Dot → 5-point Star → Crescent → Dot' },
    { mode: 'star-only', val: 1, label: '★ ONLY', title: 'Fast cut: Dot → 5-point Star → Dot' },
    { mode: 'crescent-only', val: 2, label: '☾ ONLY', title: 'Crescent sting: Dot → Pakistan Flag Crescent → Dot' },
];
const HOLD_FEEL_MODES: { mode: StarHoldFeel; val: number; label: string; title: string }[] = [
    { mode: 'drift', val: 0, label: 'DRIFT', title: 'Subtle slow floating drift during Star and Crescent holds' },
    { mode: 'still', val: 1, label: 'STILL', title: 'Crisp full stop during holds before spinning to the next shape' },
];

const SPIN_SNAP_OPTIONS = SPIN_MODES.map(({ label, val, title }) => ({ label, val, title }));
const SEQUENCE_SNAP_OPTIONS = SEQUENCE_MODES.map(({ label, val, title }) => ({ label, val, title }));
const HOLD_FEEL_SNAP_OPTIONS = HOLD_FEEL_MODES.map(({ label, val, title }) => ({ label, val, title }));
const EMPTY_SHEEN_CUES: readonly StarSpinCue[] = [];

const toCleanStepSeconds = (ms: number): number => Number(((Math.round(ms / 50) * 50) / 1000).toFixed(2));

const ChannelHeader: React.FC<{ title: string; subtitle: string; active: boolean; onToggle: () => void }> = ({ title, subtitle, active, onToggle }) => (
    <div className="tpe-flex-row tpe-motion-channel-head">
        <div className="tpe-flex-col tpe-motion-channel-copy">
            <span className="tpe-motion-channel-title">{title}</span>
            <span className="tpe-motion-channel-sub">{subtitle}</span>
        </div>
        <button type="button" aria-pressed={active} onClick={onToggle} className="tpe-mode-btn tpe-motion-toggle" data-active={active}>
            {active ? 'ON' : 'OFF'}
        </button>
    </div>
);

const MotionCuePills: React.FC<{
    label: string;
    glyph: string;
    noun: string;
    cues: readonly StarSpinCue[];
    isPlaying: boolean;
    activeDisplayTime: number;
    liveClock?: LivePlaybackClock;
    defaultDirection?: "ltr" | "rtl";
    onSeekTo: (t: number) => void;
    onToggleDirection?: (id: string) => void;
    onRemove: (id: string) => void;
}> = ({ label, glyph, noun, cues, isPlaying, activeDisplayTime, liveClock, defaultDirection = "ltr", onSeekTo, onToggleDirection, onRemove }) => (
    <div className="tpe-flex-row tpe-motion-cue-bar">
        <span className="tpe-motion-cues-label">{label}</span>
        {cues.map((cue) => {
            const tc = formatTimecode(cue.time);
            const dir = cue.direction ?? defaultDirection;
            return (
                <div key={cue.id} className="tpe-flex-row tpe-tabular-nums tpe-motion-cue-pill" data-near={!isPlaying && Math.abs(cue.time - activeDisplayTime) <= 0.08}>
                    <button type="button" onClick={() => { const curT = liveClock ? liveClock.getTime() : activeDisplayTime; if (Math.abs(cue.time - curT) > 0.005) onSeekTo(cue.time); }} title={`Seek to ${noun} at ${tc}`} className="tpe-motion-cue-jump">
                        {glyph} {tc}
                    </button>
                    {onToggleDirection && (
                        <button
                            type="button"
                            onClick={() => onToggleDirection(cue.id)}
                            title={`Flip ${noun} direction at ${tc} (${dir === "rtl" ? "Right → Left" : "Left → Right"})`}
                            className="tpe-motion-cue-dir"
                        >
                            {dir === "rtl" ? "R→L" : "L→R"}
                        </button>
                    )}
                    <button type="button" aria-label={`Delete ${noun} at ${tc}`} onClick={() => onRemove(cue.id)} title="Delete cue" className="tpe-motion-cue-del">×</button>
                </div>
            );
        })}
    </div>
);

interface MotionCueActionBarProps {
    label?: string;
    glyph: string;
    cueNoun: string;
    parkedCue?: StarSpinCue;
    isPlaying: boolean;
    activeDisplayTime: number;
    addButtonRef: React.RefObject<HTMLButtonElement | null>;
    addTitle: string;
    hasQuick0: boolean;
    quick0Time: number;
    quick0Label: string;
    quick0Title: string;
    storyStart: number;
    hasStoryCue: boolean;
    storyTitle: string;
    defaultDirection?: "ltr" | "rtl";
    previewLabel: string;
    previewTitle: string;
    leading?: React.ReactNode;
    trailing?: React.ReactNode;
    onAddCue: () => void;
    onQuickAdd: (t: number) => void;
    onRemoveCue: (id: string) => void;
    onToggleDirection?: (id: string) => void;
    onPreview: () => void;
}

const MotionCueActionBar: React.FC<MotionCueActionBarProps> = ({
    label, glyph, cueNoun, parkedCue, activeDisplayTime, addButtonRef, addTitle,
    hasQuick0, quick0Time, quick0Label, quick0Title, storyStart, hasStoryCue, storyTitle,
    defaultDirection = "ltr", previewLabel, previewTitle, leading, trailing,
    onAddCue, onQuickAdd, onRemoveCue, onToggleDirection, onPreview,
}) => (
    <div className="tpe-flex-row tpe-motion-cue-bar">
        {label && <span className="tpe-motion-cues-label">{label}</span>}
        {leading}
        {parkedCue ? (
            <div className="tpe-flex-row tpe-tabular-nums tpe-motion-parked-pill">
                <span>{glyph} AT {formatTimecode(parkedCue.time)}</span>
                {onToggleDirection && (
                    <button type="button" onClick={() => onToggleDirection(parkedCue.id)} className="tpe-motion-cue-dir" title="Flip this cue's sheen direction">
                        {(parkedCue.direction ?? defaultDirection) === "rtl" ? "R→L" : "L→R"}
                    </button>
                )}
                <button type="button" aria-label={`Remove ${cueNoun} cue at ${formatTimecode(parkedCue.time)}`} onClick={() => onRemoveCue(parkedCue.id)} className="tpe-motion-parked-remove" title={`Remove ${cueNoun} cue at playhead`}>✕</button>
            </div>
        ) : (
            <button ref={addButtonRef} type="button" onClick={onAddCue} className="tpe-mode-btn tpe-tabular-nums tpe-motion-add-cue" title={addTitle}>{`+ ${glyph} AT ${formatTimecode(activeDisplayTime)}`}</button>
        )}
        {!hasQuick0 && <button type="button" onClick={() => onQuickAdd(quick0Time)} className="tpe-mode-btn tpe-motion-quick-cue" title={quick0Title}>{quick0Label}</button>}
        {storyStart > 0.2 && !hasStoryCue && <button type="button" onClick={() => onQuickAdd(storyStart)} className="tpe-mode-btn tpe-tabular-nums tpe-motion-quick-cue" title={storyTitle}>+ STORY</button>}
        {trailing}
        <button type="button" onClick={onPreview} className="tpe-mode-btn tpe-motion-preview-btn" title={previewTitle}>{previewLabel}</button>
    </div>
);

/**
 * On-demand Motion & Flag-Star Control Deck allowing exact placement of P. dot -> 5-point star cues,
 * live preview testing, spin style/speed/hold/size tuning, and independent motion channel switches.
 */
export const MotionControlDeck: React.FC<MotionControlDeckProps> = ({
    draft,
    activeDisplayTime,
    isPlaying = false,
    isLetterboxActive = false,
    liveClock,
    storyStart,
    onUpdateDraft,
    onSeekTo,
    onPreviewStar,
    onPreviewSheen,
    onJumpCue,
}) => {
    const masterMotionOn = draft.enableMotion !== false;
    const wordmarkOn = masterMotionOn && draft.motionWordmark !== false;
    const textOn = masterMotionOn && draft.motionText !== false;
    const logoOn = masterMotionOn && draft.enableLogo !== false;
    const progressBarOn = draft.showProgressBar !== false;
    const [activeAsset, setActiveAsset] = useState<MotionAssetTab | null>(null);
    const addCueBtnRef = useRef<HTMLButtonElement>(null);
    const addSheenBtnRef = useRef<HTMLButtonElement>(null);
    const lastTcRef = useRef("");

    const rawCues = draft.starCues ?? DEFAULT_STAR_CUES;
    const rawSheenCues = draft.sheenCues ?? EMPTY_SHEEN_CUES;
    const { storyIdx } = getTimelineStructure(draft.scenes);
    const storyLabel = storyIdx >= 0 ? getSceneRoleLabel(draft.scenes, storyIdx) : "STORY";
    const isLogoOpen = activeAsset === 'logo';
    const isWordmarkOpen = activeAsset === 'wordmark';
    const isProgressOpen = activeAsset === 'progress';
    const sortedCues = isLogoOpen ? rawCues.toSorted((a, b) => a.time - b.time) : rawCues;
    const sortedSheenCues = isWordmarkOpen ? rawSheenCues.toSorted((a, b) => a.time - b.time) : rawSheenCues;

    const parkedCue = isLogoOpen && !isPlaying ? sortedCues.find((c) => Math.abs(c.time - activeDisplayTime) <= 0.08) : undefined;
    const parkedSheenCue = isWordmarkOpen && !isPlaying ? sortedSheenCues.find((c) => Math.abs(c.time - activeDisplayTime) <= 0.08) : undefined;
    const hasHookCue = isLogoOpen && sortedCues.some((c) => c.time <= 0.15);
    const hasStoryCue = isLogoOpen && storyStart > 0.2 && sortedCues.some((c) => Math.abs(c.time - storyStart) <= 0.15);
    const hasHookSheen = isWordmarkOpen && sortedSheenCues.some((c) => Math.abs(c.time - 0.7) <= 0.15);
    const hasStorySheen = isWordmarkOpen && storyStart > 0.2 && sortedSheenCues.some((c) => Math.abs(c.time - storyStart) <= 0.15);

    const trackStar = isLogoOpen && logoOn;
    const trackSheen = isWordmarkOpen;

    useLiveClockEffect(
        isPlaying && (trackStar || trackSheen),
        liveClock,
        (frame, force) => {
            const tc = formatTimecode(frame.time);
            if (!force && tc === lastTcRef.current) return;
            lastTcRef.current = tc;
            if (trackStar) setTextFast(addCueBtnRef.current, `+ ★ AT ${tc}`);
            if (trackSheen) setTextFast(addSheenBtnRef.current, `+ ✦ AT ${tc}`);
        },
        () => {
            lastTcRef.current = "";
            const tc = formatTimecode(activeDisplayTime);
            if (trackStar) setTextFast(addCueBtnRef.current, `+ ★ AT ${tc}`);
            if (trackSheen) setTextFast(addSheenBtnRef.current, `+ ✦ AT ${tc}`);
        }
    );

    const isCurrentFrameLetterbox = useLiveLetterbox(
        Boolean(isLetterboxActive),
        isPlaying,
        liveClock,
        isProgressOpen && progressBarOn && draft.aspectRatio === '4:5'
    );

    const spinVal = isLogoOpen ? SPIN_MODES.findIndex((m) => m.mode === (draft.starSpinMode ?? 'ccw')) : 0;
    const sequenceVal = isLogoOpen ? SEQUENCE_MODES.findIndex((m) => m.mode === (draft.starSequence ?? 'star-crescent')) : 0;
    const holdFeelVal = isLogoOpen ? HOLD_FEEL_MODES.findIndex((m) => m.mode === (draft.starHoldFeel ?? 'drift')) : 0;
    const morphMs = Math.round((draft.starMorphDuration ?? 0.45) * 1000);
    const holdMs = Math.round((draft.starHoldDuration ?? 0.5) * 1000);
    const starScale = Math.round(draft.starScale ?? 100);

    const patchField = <K extends keyof VideoDraft>(key: K, next: VideoDraft[K], fallback: VideoDraft[K]) => {
        if ((draft[key] ?? fallback) !== next) onUpdateDraft({ ...draft, [key]: next });
    };

    const onSelectSequence = (v: number) => patchField('starSequence', SEQUENCE_MODES[v]?.mode ?? 'star-crescent', 'star-crescent');
    const onSelectHoldFeel = (v: number) => patchField('starHoldFeel', HOLD_FEEL_MODES[v]?.mode ?? 'drift', 'drift');
    const onSelectSpinStyle = (v: number) => patchField('starSpinMode', SPIN_MODES[v]?.mode ?? 'ccw', 'ccw');
    const onChangeMorph = (ms: number) => patchField('starMorphDuration', toCleanStepSeconds(ms), 0.45);
    const onChangeHold = (ms: number) => patchField('starHoldDuration', toCleanStepSeconds(ms), 0.5);
    const onChangeScale = (pct: number) => patchField('starScale', pct, 100);

    const addCue = (kind: 'star' | 'sheen', targetTime: number) => {
        if (!Number.isFinite(targetTime)) return;
        const rounded = Math.max(0, round2(targetTime));
        const sorted = kind === 'star' ? sortedCues : sortedSheenCues;
        const existing = sorted.find((c) => Math.abs(c.time - rounded) <= 0.08);
        if (existing) {
            if (Math.abs(existing.time - liveTime()) > 0.005) onSeekTo(existing.time);
            return;
        }
        const cue: StarSpinCue = kind === 'star'
            ? { id: `star-${generateShortId()}`, time: rounded }
            : { id: `sheen-${generateShortId()}`, time: rounded, direction: draft.sheenDirection ?? "ltr" };
        const nextList = [...(kind === 'star' ? rawCues : rawSheenCues), cue].toSorted((a, b) => a.time - b.time);
        onUpdateDraft(kind === 'star' ? { ...draft, starCues: nextList } : { ...draft, sheenCues: nextList, enableMotion: true });
    };

    const removeCue = (id: string) => onUpdateDraft({ ...draft, starCues: rawCues.filter((c) => c.id !== id) });
    const removeSheenCue = (id: string) => {
        const nextSheen = rawSheenCues.filter((c) => c.id !== id);
        onUpdateDraft({ ...draft, sheenCues: nextSheen.length ? nextSheen : undefined });
    };
    const toggleSheenCueDirection = (id: string) => {
        const fallback = draft.sheenDirection ?? "ltr";
        onUpdateDraft({
            ...draft,
            sheenCues: rawSheenCues.map((c) => (c.id === id ? { ...c, direction: (c.direction ?? fallback) === "rtl" ? "ltr" : "rtl" } : c)),
        });
    };

    const toggleChannel = (channel: 'logo' | 'wordmark' | 'text') => {
        const nextWordmark = channel === 'wordmark' ? !wordmarkOn : wordmarkOn;
        const nextText = channel === 'text' ? !textOn : textOn;
        const nextLogo = channel === 'logo' ? !logoOn : logoOn;
        onUpdateDraft({
            ...draft,
            motionWordmark: nextWordmark,
            motionText: nextText,
            enableLogo: nextLogo,
            enableMotion: nextWordmark || nextText || nextLogo || rawSheenCues.length > 0,
        });
    };

    const liveTime = () => (isPlaying && liveClock ? liveClock.getTime() : activeDisplayTime);

    return (
        <div className="tpe-flex-col tpe-motion-deck">
            <div className="tpe-flex-row tpe-motion-top-row">
                <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Motion assets">
                    {ASSET_TABS.map((tab) => (
                        <button
                            key={tab.id}
                            type="button"
                            aria-expanded={activeAsset === tab.id}
                            onClick={() => { lastTcRef.current = ""; setActiveAsset((p) => (p === tab.id ? null : tab.id)); }}
                            className="tpe-mode-btn tpe-nested-action"
                            data-active={activeAsset === tab.id}
                            title={tab.title}
                        >
                            {tab.label}
                        </button>
                    ))}
                </div>
            </div>

            {activeAsset !== null && (
                <div className="tpe-deck-surface tpe-flex-col tpe-motion-panel">
                    {activeAsset === 'text' && (
                        <ChannelHeader title="TEXT MOTION" subtitle="Kinetic headline slide-in and // slash pulse" active={textOn} onToggle={() => toggleChannel('text')} />
                    )}

                    {isProgressOpen && (
                        <div className="tpe-flex-col tpe-motion-channel-stack">
                            <ChannelHeader title="PROGRESS BAR" subtitle="4px gold timeline line on preview & export" active={progressBarOn} onToggle={() => onUpdateDraft({ ...draft, showProgressBar: !progressBarOn })} />
                            {progressBarOn && draft.aspectRatio === '4:5' && (() => {
                                const isPlacementLockedToCanvas = !isCurrentFrameLetterbox;
                                const isCanvasPinned = isPlacementLockedToCanvas || draft.progressBarAnchor === 'canvas';
                                return (
                                    <div className="tpe-flex-col tpe-section-divider tpe-framing-section">
                                        <div className="tpe-flex-row tpe-motion-channel-head">
                                            <span className="tpe-motion-channel-title">4:5 PLACEMENT</span>
                                            <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="4:5 progress bar placement" data-locked={isPlacementLockedToCanvas || undefined}>
                                                <button
                                                    type="button"
                                                    disabled={isPlacementLockedToCanvas}
                                                    aria-pressed={!isCanvasPinned}
                                                    onClick={() => onUpdateDraft({ ...draft, progressBarAnchor: 'footage' })}
                                                    className="tpe-mode-btn tpe-motion-toggle"
                                                    data-active={!isCanvasPinned}
                                                    title={isPlacementLockedToCanvas ? 'Zoom out below 100% to attach progress bar below the video' : 'Attach 4px gold bar directly below the 4:5 video box (auto-docks to canvas bottom at ≥100% zoom & Outro)'}
                                                >
                                                    BELOW VIDEO
                                                </button>
                                                <button
                                                    type="button"
                                                    disabled={isPlacementLockedToCanvas}
                                                    aria-pressed={isCanvasPinned}
                                                    onClick={() => onUpdateDraft({ ...draft, progressBarAnchor: 'canvas' })}
                                                    className="tpe-mode-btn tpe-motion-toggle"
                                                    data-active={isCanvasPinned}
                                                    title={isPlacementLockedToCanvas ? 'Hard-defaulted to canvas bottom at ≥100% zoom' : 'Pin 4px gold bar permanently to the bottom edge of the 4:5 canvas'}
                                                >
                                                    CANVAS BOTTOM
                                                </button>
                                            </div>
                                        </div>
                                        <span className="tpe-motion-channel-sub">
                                            {isPlacementLockedToCanvas
                                                ? 'Locked to canvas bottom at ≥100% zoom — zoom out (<100%) to enable.'
                                                : 'Tracks below zoomed-out footage or pins to canvas bottom.'}
                                        </span>
                                    </div>
                                );
                            })()}
                        </div>
                    )}

                    {isWordmarkOpen && (
                        <>
                            <div className="tpe-flex-col tpe-motion-channel-stack">
                                <ChannelHeader title="INTRO WIPE" subtitle="0.62s PAKISTAN / EDIT type-reveal on entry" active={wordmarkOn} onToggle={() => toggleChannel('wordmark')} />
                                <MotionCueActionBar
                                    label="GOLD SHEEN:"
                                    glyph="✦"
                                    cueNoun="gold sheen"
                                    parkedCue={parkedSheenCue}
                                    isPlaying={isPlaying}
                                    activeDisplayTime={activeDisplayTime}
                                    addButtonRef={addSheenBtnRef}
                                    addTitle="Trigger a gold specular sheen sweep across PAKISTAN EDIT at the current playhead timestamp"
                                    hasQuick0={hasHookSheen}
                                    quick0Time={0.7}
                                    quick0Label="+ 0.7s"
                                    quick0Title="Add gold sheen cue right after intro (00:00.7)"
                                    storyStart={storyStart}
                                    hasStoryCue={hasStorySheen}
                                    storyTitle={`Add gold sheen cue at ${storyLabel} start (${formatTimecode(storyStart)})`}
                                    defaultDirection={draft.sheenDirection ?? "ltr"}
                                    previewLabel="▶ TEST SHEEN"
                                    previewTitle="Preview gold specular sheen sweep live on the monitor"
                                    onAddCue={() => addCue('sheen', liveTime())}
                                    onQuickAdd={(t) => addCue('sheen', t)}
                                    onRemoveCue={removeSheenCue}
                                    onToggleDirection={toggleSheenCueDirection}
                                    onPreview={onPreviewSheen}
                                    trailing={
                                        <button
                                            type="button"
                                            aria-pressed={draft.sheenDirection === 'rtl'}
                                            onClick={() => onUpdateDraft({ ...draft, sheenDirection: draft.sheenDirection === 'rtl' ? 'ltr' : 'rtl' })}
                                            className="tpe-mode-btn tpe-motion-quick-cue"
                                            data-active={draft.sheenDirection === 'rtl'}
                                            title="Default direction for new sheen cues & Test Sheen (Left → Right vs 180° Right → Left)"
                                        >
                                            {draft.sheenDirection === 'rtl' ? 'R → L' : 'L → R'}
                                        </button>
                                    }
                                />
                            </div>

                            {sortedSheenCues.length > 0 && (
                                <MotionCuePills label="SHEEN CUES:" glyph="✦" noun="gold sheen cue" cues={sortedSheenCues} isPlaying={isPlaying} activeDisplayTime={activeDisplayTime} liveClock={liveClock} defaultDirection={draft.sheenDirection ?? "ltr"} onSeekTo={onSeekTo} onToggleDirection={toggleSheenCueDirection} onRemove={removeSheenCue} />
                            )}
                        </>
                    )}

                    {isLogoOpen && (
                        <>
                            <div className="tpe-flex-col tpe-motion-channel-stack">
                                <ChannelHeader title="P. LOGO MOTION" subtitle="Dot → 5-point star / crescent cues" active={logoOn} onToggle={() => toggleChannel('logo')} />
                                {logoOn && (
                                    <MotionCueActionBar
                                        glyph="★"
                                        cueNoun="star spin"
                                        parkedCue={parkedCue}
                                        isPlaying={isPlaying}
                                        activeDisplayTime={activeDisplayTime}
                                        addButtonRef={addCueBtnRef}
                                        addTitle="Trigger P. dot → 5-point star → dot animation at the current playhead timestamp"
                                        hasQuick0={hasHookCue}
                                        quick0Time={0}
                                        quick0Label="+ 0s"
                                        quick0Title="Add star spin cue at 01. Hook start (00:00.0)"
                                        storyStart={storyStart}
                                        hasStoryCue={hasStoryCue}
                                        storyTitle={`Add star spin cue right at ${storyLabel} start (${formatTimecode(storyStart)})`}
                                        previewLabel="▶ TEST SPIN"
                                        previewTitle="Preview the P. dot → 5-point star → dot animation live right now on the monitor"
                                        onAddCue={() => addCue('star', liveTime())}
                                        onQuickAdd={(t) => addCue('star', t)}
                                        onRemoveCue={removeCue}
                                        onPreview={onPreviewStar}
                                        leading={sortedCues.length > 1 ? (
                                            <div className="tpe-mode-cluster" role="group" aria-label="Navigate star cues">
                                                <button type="button" aria-label="Jump to previous star cue" onClick={() => onJumpCue('prev')} className="tpe-cycle-arrow" title="Previous star cue"><ChevronLeftIcon /></button>
                                                <button type="button" aria-label="Jump to next star cue" onClick={() => onJumpCue('next')} className="tpe-cycle-arrow" title="Next star cue"><ChevronRightIcon /></button>
                                            </div>
                                        ) : undefined}
                                    />
                                )}
                            </div>

                            {logoOn && sortedCues.length > 0 && (
                                <MotionCuePills label="STAR CUES:" glyph="★" noun="star cue" cues={sortedCues} isPlaying={isPlaying} activeDisplayTime={activeDisplayTime} liveClock={liveClock} onSeekTo={onSeekTo} onRemove={removeCue} />
                            )}

                            {logoOn && (
                                <div className="tpe-flex-row tpe-motion-tuning-row">
                                    <div className="tpe-flex-col tpe-kf-col">
                                        <span className="tpe-motion-col-label">SEQUENCE</span>
                                        <SnapCap ariaLabel="Emblem morph sequence" value={sequenceVal >= 0 ? sequenceVal : 0} options={SEQUENCE_SNAP_OPTIONS} onSelect={onSelectSequence} />
                                    </div>
                                    <div className="tpe-flex-col tpe-kf-col">
                                        <span className="tpe-motion-col-label">HOLD FEEL</span>
                                        <SnapCap ariaLabel="Hold motion feel" value={holdFeelVal >= 0 ? holdFeelVal : 0} options={HOLD_FEEL_SNAP_OPTIONS} onSelect={onSelectHoldFeel} />
                                    </div>
                                    <div className="tpe-flex-col tpe-kf-col">
                                        <span className="tpe-motion-col-label">SPIN STYLE</span>
                                        <SnapCap ariaLabel="Star rotation style" value={spinVal >= 0 ? spinVal : 0} options={SPIN_SNAP_OPTIONS} onSelect={onSelectSpinStyle} />
                                    </div>
                                    <ScrubPillSlider label="MORPH" value={morphMs} defaultValue={450} min={200} max={1500} step={50} unit="ms" width="110px" height="20px" title="Dot -> Star morph & spin speed in milliseconds (default 450ms)" onChange={onChangeMorph} />
                                    <ScrubPillSlider label="HOLD" value={holdMs} defaultValue={500} min={0} max={2500} step={50} unit="ms" width="106px" height="20px" title="How long the 5-point star holds its silhouette before spinning back into the dot" onChange={onChangeHold} />
                                    <ScrubPillSlider label="SIZE" value={starScale} defaultValue={100} min={75} max={160} unit="%" width="98px" height="20px" title="5-point star expansion size relative to default" onChange={onChangeScale} />
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}
        </div>
    );
};
