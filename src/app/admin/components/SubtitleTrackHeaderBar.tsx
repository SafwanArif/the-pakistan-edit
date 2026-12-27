"use client";

import React from "react";
import {
    TRANSCRIBE_LANGUAGE_OPTIONS,
    getSceneRoleLabel,
    type TimelineScene,
    type TranscribeLanguageMode,
} from "@/types/news";
import { handleTabKeyDown } from "../utils/domUtils";
import { SegmentedControl } from "./StudioPrimitives";

interface SubtitleTrackHeaderBarProps {
    scenes: readonly TimelineScene[];
    customVideoEntries: readonly { scene: TimelineScene; idx: number }[];
    activeCustomScene: TimelineScene | null;
    masterTotalCount: number;
    subtitlesLength: number;
    isTranscribing: boolean;
    activeLang: TranscribeLanguageMode;
    onSelectScope: (scope: string) => void;
    onSelectLang: (lang: TranscribeLanguageMode) => void;
}

/** Clip-scope selector (`MASTER` / custom scenes) and empty-track language controls. */
export const SubtitleTrackHeaderBar: React.FC<SubtitleTrackHeaderBarProps> = ({
    scenes,
    customVideoEntries,
    activeCustomScene,
    masterTotalCount,
    subtitlesLength,
    isTranscribing,
    activeLang,
    onSelectScope,
    onSelectLang,
}) => {
    const scopeIds: string[] = ["master", ...customVideoEntries.map((e) => e.scene.id)];
    const selectScope = (nextIdx: number) => {
        const nextId = scopeIds[nextIdx];
        if (nextId) onSelectScope(nextId);
    };

    if (customVideoEntries.length === 0 && subtitlesLength > 0) return null;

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
                            const count = scene.subtitles?.length ?? 0;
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
                </div>
            )}
        </>
    );
};
