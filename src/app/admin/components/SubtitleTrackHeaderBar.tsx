"use client";

import React from "react";
import {
    TRANSCRIBE_LANGUAGE_OPTIONS,
    getSceneRoleLabel,
    type SubtitleSegment,
    type SubtitleTrackId,
    type TimelineScene,
    type TranscribeLanguageMode,
} from "@/types/news";
import { TrashIcon } from "@/components/icons/TPEIcons";
import { handleTabKeyDown } from "../utils/domUtils";
import { SegmentedControl } from "./StudioPrimitives";

interface SubtitleTrackHeaderBarProps {
    scenes: readonly TimelineScene[];
    customVideoEntries: readonly { scene: TimelineScene; idx: number }[];
    activeCustomScene: TimelineScene | null;
    masterTotalCount: number;
    scopeLabel: string;
    activeTrack: SubtitleTrackId;
    hasSecondaryTrack: boolean;
    scopedPrimarySubs: readonly SubtitleSegment[];
    scopedSecondarySubs: readonly SubtitleSegment[];
    subtitlesLength: number;
    isTranscribing: boolean;
    activeLang: TranscribeLanguageMode;
    canSkipCc1: boolean;
    skipCc1: boolean;
    onSelectScope: (scope: string) => void;
    onSelectTrack: (track: SubtitleTrackId) => void;
    onAddCc2: () => void;
    onRemoveCc2: () => void;
    onSwapPositions: () => void;
    onClearTrack: () => void;
    onSelectLang: (lang: TranscribeLanguageMode) => void;
    onToggleSkipCc1: () => void;
}

/** Clip-scope selector (`MASTER` / custom scenes), `CC 1` / `CC 2` track bar, and empty-track language controls. */
export const SubtitleTrackHeaderBar: React.FC<SubtitleTrackHeaderBarProps> = ({
    scenes,
    customVideoEntries,
    activeCustomScene,
    masterTotalCount,
    scopeLabel,
    activeTrack,
    hasSecondaryTrack,
    scopedPrimarySubs,
    scopedSecondarySubs,
    subtitlesLength,
    isTranscribing,
    activeLang,
    canSkipCc1,
    skipCc1,
    onSelectScope,
    onSelectTrack,
    onAddCc2,
    onRemoveCc2,
    onSwapPositions,
    onClearTrack,
    onSelectLang,
    onToggleSkipCc1,
}) => {
    const canClearActiveTrack = subtitlesLength > 0;
    const canDeleteCc2Track = activeTrack === "secondary" && hasSecondaryTrack && subtitlesLength === 0;
    const showRightTrackAction = canClearActiveTrack || canDeleteCc2Track;
    const showLeftTrackSwap = hasSecondaryTrack;

    const scopeIds: string[] = ["master", ...customVideoEntries.map((e) => e.scene.id)];
    const selectScope = (nextIdx: number) => {
        const nextId = scopeIds[nextIdx];
        if (nextId) onSelectScope(nextId);
    };

    return (
        <>
            {customVideoEntries.length > 0 && (
                <div className="tpe-flex-row tpe-sub-track-bar" role="tablist" aria-label="Clip subtitle source">
                    <div className="tpe-mode-cluster tpe-sub-cluster">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={!activeCustomScene}
                            tabIndex={!activeCustomScene ? 0 : -1}
                            onKeyDown={(e) => handleTabKeyDown(e, 0, scopeIds.length, selectScope)}
                            onClick={() => onSelectScope("master")}
                            className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                            data-active={!activeCustomScene}
                            title="Edit subtitles timed to the Master clip"
                        >
                            MASTER{masterTotalCount > 0 ? ` (${masterTotalCount})` : ""}
                        </button>
                        {customVideoEntries.map(({ scene, idx }, entryPos) => {
                            const count = (scene.subtitles?.length ?? 0) + (scene.secondarySubtitles?.length ?? 0);
                            const label = `${getSceneRoleLabel(scenes, idx)}${scene.hidden ? " (HIDDEN)" : ""}`;
                            const selected = activeCustomScene?.id === scene.id;
                            return (
                                <button
                                    key={scene.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    tabIndex={selected ? 0 : -1}
                                    onKeyDown={(e) => handleTabKeyDown(e, entryPos + 1, scopeIds.length, selectScope)}
                                    onClick={() => onSelectScope(scene.id)}
                                    className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                                    data-active={selected}
                                    title={`Edit independent subtitles timed to ${label}'s uploaded clip`}
                                >
                                    {label} ({count})
                                </button>
                            );
                        })}
                    </div>
                </div>
            )}
            <div className="tpe-flex-row tpe-sub-track-bar" aria-label="Subtitle tracks">
                {showLeftTrackSwap ? (
                    <button
                        type="button"
                        onClick={onSwapPositions}
                        className="tpe-mode-btn tpe-icon-btn tpe-sub-track-swap"
                        aria-label="Swap CC 1 and CC 2 vertical positions"
                        title="Swap CC 1 & CC 2 vertical positions (position, Y shift, and grow direction)"
                    >
                        ⇅
                    </button>
                ) : showRightTrackAction ? (
                    <span aria-hidden="true" className="tpe-sub-track-spacer" />
                ) : null}
                <div className="tpe-mode-cluster tpe-sub-cluster" role="tablist" aria-label="Subtitle tracks">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={activeTrack === "primary"}
                        tabIndex={activeTrack === "primary" ? 0 : -1}
                        onKeyDown={(e) => {
                            if (hasSecondaryTrack) handleTabKeyDown(e, 0, 2, (i) => onSelectTrack(i === 0 ? "primary" : "secondary"));
                        }}
                        onClick={() => onSelectTrack("primary")}
                        className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                        data-active={activeTrack === "primary"}
                        title={`Primary subtitle track (CC 1) for ${scopeLabel}`}
                    >
                        CC 1{scopedPrimarySubs.length > 0 ? ` (${scopedPrimarySubs.length})` : ""}
                    </button>
                    {hasSecondaryTrack ? (
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTrack === "secondary"}
                            tabIndex={activeTrack === "secondary" ? 0 : -1}
                            onKeyDown={(e) => handleTabKeyDown(e, 1, 2, (i) => onSelectTrack(i === 0 ? "primary" : "secondary"))}
                            onClick={() => onSelectTrack("secondary")}
                            className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                            data-active={activeTrack === "secondary"}
                            title={`Secondary subtitle track (CC 2) for ${scopeLabel}`}
                        >
                            CC 2{scopedSecondarySubs.length > 0 ? ` (${scopedSecondarySubs.length})` : ""}
                        </button>
                    ) : (
                        <button
                            type="button"
                            onClick={onAddCc2}
                            className="tpe-mode-btn tpe-sub-util-btn"
                            title={`Add an independent second subtitle track (CC 2) for ${scopeLabel}`}
                        >
                            + CC 2
                        </button>
                    )}
                </div>
                {canClearActiveTrack ? (
                    <button
                        type="button"
                        disabled={isTranscribing}
                        onClick={onClearTrack}
                        className="tpe-mode-btn tpe-icon-btn tpe-sub-track-remove"
                        aria-label={`Clear all subtitles on ${activeTrack === "secondary" ? "CC 2" : "CC 1"} (${scopeLabel})`}
                        title={`Clear all subtitles on ${activeTrack === "secondary" ? "CC 2" : "CC 1"}`}
                    >
                        ×
                    </button>
                ) : canDeleteCc2Track ? (
                    <button
                        type="button"
                        disabled={isTranscribing}
                        onClick={onRemoveCc2}
                        className="tpe-mode-btn tpe-icon-btn tpe-sub-track-remove tpe-sub-track-delete"
                        aria-label={`Delete CC 2 subtitle track from ${scopeLabel}`}
                        title={`Delete CC 2 subtitle track from ${scopeLabel}`}
                    >
                        <TrashIcon width={10} height={10} />
                    </button>
                ) : showLeftTrackSwap ? (
                    <span aria-hidden="true" className="tpe-sub-track-spacer" />
                ) : null}
            </div>
            {subtitlesLength === 0 && (
                <div className="tpe-flex-row tpe-sub-track-bar">
                    <SegmentedControl
                        ariaLabel="Transcription language"
                        value={activeLang}
                        options={TRANSCRIBE_LANGUAGE_OPTIONS.map((opt) => ({
                            value: opt.id,
                            label: opt.label,
                            title: opt.title,
                        }))}
                        onChange={onSelectLang}
                        disabled={isTranscribing}
                        className="tpe-mode-cluster tpe-sub-cluster"
                        buttonClassName="tpe-mode-btn tpe-sub-cc-btn"
                    />
                    {canSkipCc1 && (
                        <button
                            type="button"
                            aria-pressed={skipCc1}
                            disabled={isTranscribing}
                            onClick={onToggleSkipCc1}
                            className="tpe-mode-btn tpe-sub-cc-btn"
                            data-active={skipCc1}
                            title="Skip timestamps already covered by CC 1 so English cues are not re-transcribed"
                        >
                            SKIP CC 1
                        </button>
                    )}
                </div>
            )}
        </>
    );
};
