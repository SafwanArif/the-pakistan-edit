"use client";

import React, { useEffect, useReducer, useRef, useState } from "react";
import {
    type SubtitleSegment, type SubtitleTrackId, type VideoDraft,
    SUBTITLE_FONT_OPTIONS, addSecondaryTrackForScope, clamp,
    getActiveSceneAtTime, getMediaSubtitleTimelineTime, getPrimarySubtitleTrack, getSceneRoleLabel, getSecondarySubtitleTrack,
    hasSecondaryTrackForScope, hasTranslationsInSubtitles, hasUrduScriptInSubtitles, isCustomVideoScene, isUrduFontId, joinConsecutiveCues, mergeDualSpeakerCues, parseSrtContent, removeSecondaryTrackForScope, resolveSceneSubtitleOwner, resolveSubtitleFontSize,
    scanSubtitleFillers, swapSubtitleTrackPositions, type FillerSuggestion, type TranscribeLanguageMode,
} from "@/types/news";
import { generateShortId } from "@/utils/idUtils";
import { SearchIcon } from "@/components/icons/TPEIcons";
import { stopEventPropagation } from "../utils/domUtils";
import {
    ensureNastaliqFontLoaded,
    isNastaliqFontLoaded,
    scanNastaliqTightSpacing,
} from "../utils/nastaliqSpacingScanner";
import {
    applySubtitleTrackSegments,
    applySubtitleTrackStyle,
    applyTrackLanguageStyle,
    combineCueWithNext,
    insertAdjacentCue,
    splitCueDualAt,
    toggleCueSpeaker,
    updateCueText,
    updateCueTiming,
    updateCueTranslation,
} from "../utils/subtitleDraftMutations";
import { useNativePopover } from "./EditorialTools";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import { SubtitleStyleDeck, type SubtitleStylePatch } from "./SubtitleStyleDeck";
import { SubtitleRowList } from "./SubtitleRowList";
import { SubtitleCleanupCard } from "./SubtitleCleanupCard";
import { SubtitleTrackHeaderBar } from "./SubtitleTrackHeaderBar";
import {
    createInitialSubtitleTrayState,
    subtitleTrayReducer,
    type SubtitleSubPanel,
    type SubtitleTrayAction,
    type SubtitleTrayState,
    type SubtitleUndoEntry,
} from "./subtitleTrayReducer";

export {
    createInitialSubtitleTrayState,
    subtitleTrayReducer,
    type SubtitleTrayAction,
    type SubtitleTrayState,
    type SubtitleUndoEntry,
};

const EMPTY_SUBTITLES: SubtitleSegment[] = [];

const readAndParseSrtFile = async (file: File): Promise<ReturnType<typeof parseSrtContent>> => {
    try {
        const raw = await file.text();
        return parseSrtContent(raw);
    } catch {
        return { ok: false, error: "Unable to read .SRT file." };
    }
};

const writeClipboardSafe = (text: string, onCopied: () => void): void => {
    try {
        const clip = navigator.clipboard;
        if (!clip) return;
        void clip.writeText(text).then(onCopied, () => {});
    } catch { /* clipboard unavailable on insecure LAN origins */ }
};

type TrackStylePatch = SubtitleStylePatch;

interface SubtitleEditorTrayProps {
    draft: VideoDraft;
    activeDisplayTime?: number;
    isVisible?: boolean;
    onChange: (d: VideoDraft) => void;
    seekTo: (time: number) => void;
    transcribe: WhisperTranscribeController;
}

/** Inline speech-to-text subtitle generator and live per-line editor (supports dual CC 1 & CC 2 tracks and custom angle clips). */
export const SubtitleEditorTray: React.FC<SubtitleEditorTrayProps> = ({
    draft, activeDisplayTime, isVisible = true, onChange, seekTo, transcribe,
}) => {
    const scenes = draft.scenes || [];
    const customVideoEntries = scenes
        .map((scene, idx) => ({ scene, idx }))
        .filter(({ scene }) => isCustomVideoScene(scene));
    const playheadScene = activeDisplayTime !== undefined ? getActiveSceneAtTime(draft, activeDisplayTime).scene : null;
    const playheadOwner = resolveSceneSubtitleOwner(scenes, playheadScene);
    const playheadScope = playheadOwner ? playheadOwner.id : "master";
    const [selectedScope, setSelectedScope] = useState<string>(playheadScope);
    const [prevPlayheadScope, setPrevPlayheadScope] = useState<string>(playheadScope);
    if (playheadScope !== prevPlayheadScope) {
        setPrevPlayheadScope(playheadScope);
        setSelectedScope(playheadScope);
    }
    const activeCustomEntry = selectedScope !== "master"
        ? (customVideoEntries.find((entry) => entry.scene.id === selectedScope) ?? null)
        : null;
    const activeCustomScene = activeCustomEntry?.scene ?? null;

    const [requestedTrack, setRequestedTrack] = useState<SubtitleTrackId>("primary");
    const [langByTrack, setLangByTrack] = useState<Partial<Record<SubtitleTrackId, TranscribeLanguageMode>>>({});
    const [skipCc1, setSkipCc1] = useState(true);
    const hasSecondaryTrack = hasSecondaryTrackForScope(draft, activeCustomScene?.id ?? null);
    const activeTrack: SubtitleTrackId = requestedTrack === "secondary" && hasSecondaryTrack ? "secondary" : "primary";
    const trackData = activeTrack === "secondary"
        ? (getSecondarySubtitleTrack(draft) ?? getPrimarySubtitleTrack(draft))
        : getPrimarySubtitleTrack(draft);
    const scopedPrimarySubs = activeCustomScene ? (activeCustomScene.subtitles ?? EMPTY_SUBTITLES) : (draft.subtitles ?? EMPTY_SUBTITLES);
    const scopedSecondarySubs = activeCustomScene ? (activeCustomScene.secondarySubtitles ?? EMPTY_SUBTITLES) : (draft.secondarySubtitles?.subtitles ?? EMPTY_SUBTITLES);
    const subtitles = activeTrack === "secondary" ? scopedSecondarySubs : scopedPrimarySubs;
    const canSkipCc1 = activeTrack === "secondary" && scopedPrimarySubs.length > 0;
    const scopedIsUrdu = hasUrduScriptInSubtitles(subtitles) || isUrduFontId(
        activeTrack === "secondary" ? draft.secondarySubtitles?.font : draft.subtitleFont
    );
    const scopedHasTranslations = hasTranslationsInSubtitles(subtitles);
    const defaultLang: TranscribeLanguageMode = (scopedIsUrdu || (canSkipCc1 && !hasUrduScriptInSubtitles(scopedPrimarySubs))) ? "ur" : "en";
    const activeLang: TranscribeLanguageMode = langByTrack[activeTrack] ?? defaultLang;
    const setActiveLang = (mode: TranscribeLanguageMode) => {
        setLangByTrack((prev) => ({ ...prev, [activeTrack]: mode }));
        if (subtitles.length === 0) {
            const styled = applyTrackLanguageStyle(draft, activeTrack, mode);
            if (styled !== draft) onChange(styled);
        }
    };

    const scopeMediaUrl = activeCustomScene ? (activeCustomScene.mediaUrl ?? "") : draft.videoUrl;
    const scopeLabel = activeCustomEntry
        ? getSceneRoleLabel(scenes, activeCustomEntry.idx)
        : "MASTER";
    const nextSessionKey = `${activeCustomScene ? activeCustomScene.id : "master"}::${scopeMediaUrl}::${transcribe.generation}::${activeTrack}`;
    const [state, dispatch] = useReducer(
        subtitleTrayReducer,
        { sessionKey: nextSessionKey, subtitles },
        ({ sessionKey, subtitles: initialSubs }) => createInitialSubtitleTrayState(sessionKey, initialSubs)
    );
    const hasPendingCleanupState = state.undoStack.length > 0
        || Object.keys(state.rowSplitHistory).length > 0
        || state.importError !== null;
    if (state.sessionKey !== nextSessionKey || (state.trackedCleanupSubs !== subtitles && hasPendingCleanupState)) {
        dispatch({ type: "SYNC_SESSION", nextSessionKey, subtitles });
    }
    const {
        activeSubPanel, reviewIdx, skippedIds, undoStack, rowSplitHistory,
        deletedNotice, cleanupEdit, focusRowId, searchOpen, searchQuery,
        searchMatchIdx, searchScrollNonce, copiedTranscript, importError, importNotice,
    } = state;
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const srtInputRef = useRef<HTMLInputElement | null>(null);
    const srtPop = useNativePopover();
    const srtMenuRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!copiedTranscript) return;
        const id = setTimeout(() => dispatch({ type: "SET_COPIED", copied: false }), 1200);
        return () => clearTimeout(id);
    }, [copiedTranscript]);
    const copyTextToClipboard = (text: string) => {
        writeClipboardSafe(text, () => dispatch({ type: "SET_COPIED", copied: true }));
        srtPop.hide();
    };

    const patchActiveSubtitles = (nextSubs: SubtitleSegment[], enableTrack = false, preferredLang?: TranscribeLanguageMode) => {
        onChange(applySubtitleTrackSegments(draft, activeTrack, subtitles, nextSubs, {
            activeCustomEntry,
            enableTrack,
            preferredLang,
        }));
    };

    const patchActiveStyle = (patch: TrackStylePatch) => {
        onChange(applySubtitleTrackStyle(draft, activeTrack, patch));
    };

    const handleAddCc2 = () => {
        onChange(addSecondaryTrackForScope(draft, activeCustomScene?.id ?? null));
        setRequestedTrack("secondary");
    };

    const handleRemoveCc2 = () => {
        onChange(removeSecondaryTrackForScope(draft, activeCustomScene?.id ?? null));
        setRequestedTrack("primary");
    };

    const handleSwapCcPositions = () => {
        if (!draft.secondarySubtitles) return;
        onChange(swapSubtitleTrackPositions(draft));
    };

    const handleCopyTimingsFromCc1 = () => {
        if (!scopedPrimarySubs.length) return;
        const cloned: SubtitleSegment[] = scopedPrimarySubs.map((seg) => ({
            id: `sub2-${generateShortId()}`,
            start: seg.start,
            end: seg.end,
            text: "",
        }));
        patchActiveSubtitles(cloned, true, activeLang);
        dispatch({ type: "SET_PANEL", panel: "lines" });
        if (cloned[0]) dispatch({ type: "SET_FOCUS_ROW", rowId: cloned[0].id });
    };

    const handleImportSrtFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const input = e.currentTarget;
        const file = input.files?.[0];
        if (!file) return;
        const parsed = await readAndParseSrtFile(file);
        input.value = "";
        if (!parsed.ok) {
            dispatch({ type: "SET_IMPORT_STATUS", error: parsed.error, notice: null });
            return;
        }
        dispatch({
            type: "IMPORT_SUBTITLES",
            subtitles: parsed.segments,
            notice: `Imported ${parsed.segments.length} cue${parsed.segments.length === 1 ? "" : "s"} into ${scopeLabel} · ${activeTrack === "secondary" ? "CC 2" : "CC 1"}`,
        });
        patchActiveSubtitles(parsed.segments, true);
    };
    const alteredRowIds = new Set(Object.keys(rowSplitHistory));
    const showSubtitles = trackData.enabled;

    const usesNastaliqSpacing = isVisible && scopedIsUrdu && (!isUrduFontId(trackData.font) || trackData.font === "noto-nastaliq");
    const nastaliqFontSizePx = resolveSubtitleFontSize({ aspectRatio: draft.aspectRatio, subtitleFontSize: trackData.fontSize });
    const nastaliqWeight = trackData.bold ? 700 : 400;
    const nastaliqCssFamily = SUBTITLE_FONT_OPTIONS["noto-nastaliq"].cssFamily;
    const [nastaliqFontTick, setNastaliqFontTick] = useState(0);
    useEffect(() => {
        if (!usesNastaliqSpacing || isNastaliqFontLoaded(nastaliqCssFamily, nastaliqWeight, nastaliqFontSizePx)) return;
        let active = true;
        const sample = subtitles.map((s) => s.text).join(" ").slice(0, 64);
        void ensureNastaliqFontLoaded(nastaliqCssFamily, nastaliqWeight, nastaliqFontSizePx, sample).then((loaded) => {
            if (active && loaded) setNastaliqFontTick((t) => t + 1);
        });
        return () => { active = false; };
    }, [usesNastaliqSpacing, nastaliqCssFamily, nastaliqWeight, nastaliqFontSizePx, subtitles]);
    void nastaliqFontTick;

    const fillerSuggestions = isVisible ? scanSubtitleFillers(subtitles) : [];
    const spacingSuggestions = usesNastaliqSpacing
        ? scanNastaliqTightSpacing(subtitles, { fontId: trackData.font, fontSizePx: nastaliqFontSizePx, bold: trackData.bold })
        : [];
    const fillerIds = new Set(fillerSuggestions.map((s) => s.segmentId));
    const allCleanupSuggestions = spacingSuggestions.length
        ? [...fillerSuggestions, ...spacingSuggestions.filter((s) => !fillerIds.has(s.segmentId))].toSorted((a, b) => a.start - b.start)
        : fillerSuggestions;
    const isSpacingOnlyCleanup = allCleanupSuggestions.length > 0 && allCleanupSuggestions.every((s) => s.kind === "spacing");
    const pendingSuggestions = allCleanupSuggestions.filter((s) => !skippedIds.includes(s.segmentId));
    const effectiveSubPanel: SubtitleSubPanel = activeSubPanel === 'cleanup' && pendingSuggestions.length === 0 ? null : activeSubPanel;
    const isReviewingFillers = effectiveSubPanel === 'cleanup';
    const clampedReviewIdx = pendingSuggestions.length > 0 ? Math.min(reviewIdx, pendingSuggestions.length - 1) : 0;
    const activeSuggestion = isReviewingFillers && pendingSuggestions.length > 0
        ? pendingSuggestions[clampedReviewIdx]
        : undefined;

    const normalizedSearchQuery = searchQuery.trim().toLocaleLowerCase();
    const searchMatches = normalizedSearchQuery
        ? subtitles.filter((seg) => seg.text.toLocaleLowerCase().includes(normalizedSearchQuery))
        : [];
    const searchMatchIds = new Set(searchMatches.map((m) => m.id));
    const clampedSearchIdx = searchMatches.length > 0 ? Math.min(searchMatchIdx, searchMatches.length - 1) : 0;
    const activeSearchMatch = searchOpen && effectiveSubPanel === 'lines' && searchMatches.length > 0
        ? searchMatches[clampedSearchIdx]
        : undefined;

    const seekToMediaTime = (mediaStart: number) => {
        seekTo(getMediaSubtitleTimelineTime(draft, mediaStart, activeCustomScene?.id ?? null));
    };

    const handleUpdateSubtitleText = (id: string, text: string) => {
        patchActiveSubtitles(updateCueText(subtitles, id, text));
    };

    const handleUpdateTranslation = (id: string, translation: string) => {
        patchActiveSubtitles(updateCueTranslation(subtitles, id, translation));
    };

    const maxActiveDur = activeCustomScene ? activeCustomScene.mediaDuration : draft.videoDuration;
    const handleUpdateTiming = (id: string, field: 'start' | 'end', nextSec: number) => {
        const nextSubs = updateCueTiming(subtitles, id, field, nextSec, maxActiveDur);
        if (nextSubs) patchActiveSubtitles(nextSubs);
    };

    const handleInsertAdjacent = (id: string, position: 'above' | 'below') => {
        const result = insertAdjacentCue(subtitles, id, position, maxActiveDur);
        if (!result) return;
        dispatch({ type: "SET_FOCUS_ROW", rowId: result.inserted.id });
        patchActiveSubtitles(result.nextSegments);
    };

    const handleSplitDual = (id: string) => {
        const result = splitCueDualAt(subtitles, id);
        if (!result) return;
        dispatch({ type: "RECORD_ROW_HISTORY", id, entries: [result.original], focusRowId: id });
        patchActiveSubtitles(result.nextSegments);
    };

    const handleDidFocusRow = () => dispatch({ type: "SET_FOCUS_ROW", rowId: null });

    const handleRemoveSubtitle = (id: string) => {
        const idx = subtitles.findIndex((s) => s.id === id);
        if (idx < 0) return;
        dispatch({ type: "SET_DELETED_NOTICE", notice: { index: idx, segment: subtitles[idx]! } });
        patchActiveSubtitles(subtitles.filter((s) => s.id !== id));
    };

    const handleUndoDelete = () => {
        const notice = state.deletedNotice;
        if (!notice) return;
        dispatch({ type: "SET_DELETED_NOTICE", notice: null });
        if (subtitles.some((s) => s.id === notice.segment.id)) return;
        const at = clamp(notice.index, 0, subtitles.length);
        const nextSubs = [...subtitles.slice(0, at), notice.segment, ...subtitles.slice(at)]
            .toSorted((a, b) => a.start - b.start);
        patchActiveSubtitles(nextSubs);
    };

    const handleDismissDelete = () => dispatch({ type: "SET_DELETED_NOTICE", notice: null });

    const handleToggleSpeaker = (id: string) => {
        patchActiveSubtitles(toggleCueSpeaker(subtitles, id));
    };

    const combineWithNext = (id: string, combine: (a: SubtitleSegment, b: SubtitleSegment) => SubtitleSegment) => {
        const result = combineCueWithNext(subtitles, id, combine);
        if (!result) return;
        dispatch({ type: "RECORD_ROW_HISTORY", id, entries: result.originals });
        patchActiveSubtitles(result.nextSegments);
    };

    const handleJoinNext = (id: string) => combineWithNext(id, joinConsecutiveCues);
    const handleMergeDual = (id: string) => combineWithNext(id, mergeDualSpeakerCues);

    const handleUndoRow = (id: string) => {
        const stack = state.rowSplitHistory[id];
        if (!stack?.length) return;
        const idx = subtitles.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const restored = stack[stack.length - 1]!;
        dispatch({ type: "POP_ROW_HISTORY", id });
        const nextSubs = [...subtitles.slice(0, idx), ...restored, ...subtitles.slice(idx + 1)]
            .toSorted((a, b) => a.start - b.start);
        patchActiveSubtitles(nextSubs);
    };

    const handleUndo = () => {
        const entry = state.undoStack.at(-1);
        if (!entry) return;
        dispatch({ type: "UNDO_CLEANUP" });
        patchActiveSubtitles(entry.subtitles);
    };

    const openFillerReview = () => {
        if (!allCleanupSuggestions.length) return;
        dispatch({ type: "OPEN_FILLER_REVIEW" });
        seekToMediaTime(allCleanupSuggestions[0]!.start);
    };

    const advanceReview = (nextList: FillerSuggestion[], nextIndex: number) => {
        if (!nextList.length) {
            dispatch({ type: "ADVANCE_REVIEW", nextReviewIdx: 0, hasRemaining: false });
            return;
        }
        const clamped = ((nextIndex % nextList.length) + nextList.length) % nextList.length;
        dispatch({ type: "ADVANCE_REVIEW", nextReviewIdx: clamped, hasRemaining: true });
        seekToMediaTime(nextList[clamped]!.start);
    };

    const commitCleanupStep = (segmentId: string, nextSubs: SubtitleSegment[] | null, skipId?: boolean) => {
        const remaining = pendingSuggestions.filter((item) => item.segmentId !== segmentId);
        const rawIdx = Math.min(clampedReviewIdx, Math.max(0, remaining.length - 1));
        const hasRemaining = remaining.length > 0;
        const nextReviewIdx = hasRemaining ? ((rawIdx % remaining.length) + remaining.length) % remaining.length : 0;
        dispatch({
            type: "COMMIT_CLEANUP_STEP",
            segmentId,
            prevSubs: subtitles,
            nextSubs,
            curIdx: clampedReviewIdx,
            skipId,
            nextReviewIdx,
            hasRemaining,
        });
        if (nextSubs) patchActiveSubtitles(nextSubs);
        if (hasRemaining) seekToMediaTime(remaining[nextReviewIdx]!.start);
    };

    const handlePrevReview = () => advanceReview(pendingSuggestions, clampedReviewIdx - 1);
    const handleNextReview = () => advanceReview(pendingSuggestions, clampedReviewIdx + 1);
    const handleDoneReview = () => dispatch({ type: "DONE_REVIEW" });
    const handleChangeCleanupEdit = (edit: { segmentId: string; text: string } | null) =>
        dispatch({ type: "SET_CLEANUP_EDIT", edit });

    const handleAcceptSuggestion = (s: FillerSuggestion) => {
        const nextSubs = s.afterText
            ? subtitles.map((seg) => (seg.id === s.segmentId ? { ...seg, text: s.afterText } : seg))
            : subtitles.filter((seg) => seg.id !== s.segmentId);
        commitCleanupStep(s.segmentId, nextSubs);
    };

    const handleKeepSuggestion = (s: FillerSuggestion) => {
        commitCleanupStep(s.segmentId, null, true);
    };

    const handleSaveCleanupEdit = (s: FillerSuggestion) => {
        const edit = state.cleanupEdit;
        if (!edit || edit.segmentId !== s.segmentId) return;
        const trimmed = edit.text.trim();
        const nextSubs = trimmed
            ? subtitles.map((seg) => (seg.id === s.segmentId ? { ...seg, text: trimmed } : seg))
            : subtitles.filter((seg) => seg.id !== s.segmentId);
        commitCleanupStep(s.segmentId, nextSubs, true);
    };

    const handleRemoveAllFillers = () => {
        const byId = new Map(pendingSuggestions.map((s) => [s.segmentId, s.afterText]));
        const nextSubs = subtitles
            .map((seg) => (byId.has(seg.id) ? { ...seg, text: byId.get(seg.id)! } : seg))
            .filter((seg) => seg.text.trim().length > 0);
        dispatch({ type: "REMOVE_ALL_FILLERS", prevSubs: subtitles, nextSubs, curIdx: clampedReviewIdx });
        patchActiveSubtitles(nextSubs);
    };

    const closeSearch = () => dispatch({ type: "CLOSE_SEARCH" });

    const scheduleFocus = useSafeRaf();
    const handleToggleSearch = () => {
        if (searchOpen && effectiveSubPanel === 'lines') {
            closeSearch();
            return;
        }
        dispatch({ type: "OPEN_SEARCH" });
        scheduleFocus(() => { searchInputRef.current?.focus(); searchInputRef.current?.select(); });
    };

    const handleSearchQueryChange = (nextVal: string) => {
        const q = nextVal.trim().toLocaleLowerCase();
        const first = q ? subtitles.find((seg) => seg.text.toLocaleLowerCase().includes(q)) : undefined;
        dispatch({ type: "SET_SEARCH_QUERY", query: nextVal, scrollOnMatch: Boolean(first) });
        if (first) seekToMediaTime(first.start);
    };

    const cycleSearchMatch = (delta: 1 | -1) => {
        if (!searchMatches.length) return;
        const nextIdx = (clampedSearchIdx + delta + searchMatches.length) % searchMatches.length;
        dispatch({ type: "SET_SEARCH_MATCH_IDX", idx: nextIdx });
        seekToMediaTime(searchMatches[nextIdx]!.start);
    };

    const ratio = draft.aspectRatio;
    const masterTotalCount = (draft.subtitles?.length ?? 0) + (draft.secondarySubtitles?.subtitles?.length ?? 0);

    return (
        <div className="tpe-flex-col tpe-sub-tray">
            <input
                ref={srtInputRef}
                type="file"
                accept=".srt,text/plain"
                tabIndex={-1}
                aria-hidden="true"
                hidden
                onChange={handleImportSrtFile}
            />
            <SubtitleTrackHeaderBar
                scenes={scenes}
                customVideoEntries={customVideoEntries}
                activeCustomScene={activeCustomScene}
                masterTotalCount={masterTotalCount}
                scopeLabel={scopeLabel}
                activeTrack={activeTrack}
                hasSecondaryTrack={hasSecondaryTrack}
                scopedPrimarySubs={scopedPrimarySubs}
                scopedSecondarySubs={scopedSecondarySubs}
                subtitlesLength={subtitles.length}
                isTranscribing={transcribe.isTranscribing}
                activeLang={activeLang}
                canSkipCc1={canSkipCc1}
                skipCc1={skipCc1}
                onSelectScope={setSelectedScope}
                onSelectTrack={setRequestedTrack}
                onAddCc2={handleAddCc2}
                onRemoveCc2={handleRemoveCc2}
                onSwapPositions={handleSwapCcPositions}
                onClearTrack={() => {
                    dispatch({ type: "SET_PANEL", panel: null });
                    patchActiveSubtitles([]);
                }}
                onSelectLang={setActiveLang}
                onToggleSkipCc1={() => setSkipCc1((v) => !v)}
            />
            <div className="tpe-flex-row tpe-sub-strip">
                {subtitles.length === 0 ? (
                    <div className="tpe-nested-action-row tpe-nested-capsule">
                        <button
                            type="button"
                            disabled={!scopeMediaUrl || transcribe.isTranscribing}
                            onClick={() => transcribe.startTranscribe(activeTrack, activeCustomScene?.id ?? null, {
                                language: activeLang,
                                ...(canSkipCc1 && skipCc1 ? { excludeRanges: scopedPrimarySubs.map((s) => ({ start: s.start, end: s.end })) } : {}),
                            })}
                            className="tpe-mode-btn tpe-nested-action tpe-tabular-nums tpe-sub-gen-btn"
                            data-busy={transcribe.isTranscribing}
                            title={`Detect speech with local Whisper on ${scopeLabel} into ${activeTrack === "secondary" ? "CC 2" : "CC 1"}`}
                        >
                            {transcribe.isTranscribing
                                ? `TRANSCRIBING ${transcribe.progress ? `${transcribe.progress.percent}%` : ""}...`
                                : "AUTO-GENERATE SUBTITLES"}
                        </button>
                        <button
                            type="button"
                            disabled={transcribe.isTranscribing}
                            onClick={() => srtInputRef.current?.click()}
                            className="tpe-mode-btn tpe-nested-action"
                            title={`Import a source-timed .SRT subtitle file for ${scopeLabel} (${activeTrack === "secondary" ? "CC 2" : "CC 1"})`}
                        >
                            IMPORT .SRT
                        </button>
                        {activeTrack === "secondary" && scopedPrimarySubs.length > 0 && (
                            <button
                                type="button"
                                disabled={transcribe.isTranscribing}
                                onClick={handleCopyTimingsFromCc1}
                                className="tpe-mode-btn tpe-nested-action"
                                title="Clone all timestamps from CC 1 with blank lines ready to type translations"
                            >
                                COPY TIMINGS FROM CC 1
                            </button>
                        )}
                    </div>
                ) : (
                    <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Subtitle sections">
                        <button
                            type="button"
                            aria-expanded={effectiveSubPanel === 'style'}
                            onClick={() => dispatch({ type: "TOGGLE_PANEL", panel: "style" })}
                            className="tpe-mode-btn tpe-nested-action"
                            data-active={effectiveSubPanel === 'style'}
                            title="Caption on/off, placement, font, backdrop, size, speaker colour & transcript export"
                        >
                            {showSubtitles ? "STYLE" : "STYLE · OFF"}
                        </button>
                        <button
                            type="button"
                            aria-expanded={effectiveSubPanel === 'lines'}
                            onClick={() => dispatch({ type: "TOGGLE_PANEL", panel: "lines" })}
                            className="tpe-mode-btn tpe-nested-action tpe-tabular-nums"
                            data-active={effectiveSubPanel === 'lines'}
                            title="Edit subtitle text, speaker tags, quick-join or dual-speaker pair"
                        >
                            LINES ({subtitles.length})
                        </button>
                        {allCleanupSuggestions.length > 0 && (
                            <button
                                type="button"
                                aria-expanded={isReviewingFillers}
                                onClick={() => (isReviewingFillers ? dispatch({ type: "SET_PANEL", panel: null }) : openFillerReview())}
                                className="tpe-mode-btn tpe-nested-action tpe-tabular-nums"
                                data-active={isReviewingFillers}
                                title={isSpacingOnlyCleanup
                                    ? "Step through tight Nastaliq word pairs and add breathing room (3 spaces) or keep each one"
                                    : "Step through detected fillers/adlibs (erm, uh, you know, stutters) and approve or keep each one"}
                            >
                                {isSpacingOnlyCleanup ? `SPACING (${allCleanupSuggestions.length})` : `CLEANUP (${allCleanupSuggestions.length})`}
                            </button>
                        )}
                        <button
                            type="button"
                            aria-expanded={searchOpen && effectiveSubPanel === 'lines'}
                            onClick={handleToggleSearch}
                            className="tpe-mode-btn tpe-nested-action tpe-sub-find-btn"
                            data-active={searchOpen && effectiveSubPanel === 'lines'}
                            title="Search subtitles for a word and cycle through every match"
                        >
                            <SearchIcon width={10} height={10} />
                            FIND
                        </button>
                    </div>
                )}
            </div>

            {effectiveSubPanel === 'style' && subtitles.length > 0 && (
                <SubtitleStyleDeck
                    draft={draft}
                    ratio={ratio}
                    activeTrack={activeTrack}
                    activeCustomSceneId={activeCustomScene?.id ?? null}
                    trackData={trackData}
                    subtitles={subtitles}
                    scopedIsUrdu={scopedIsUrdu}
                    scopedHasTranslations={scopedHasTranslations}
                    isTranscribing={transcribe.isTranscribing}
                    copiedTranscript={copiedTranscript}
                    srtPop={srtPop}
                    srtMenuRef={srtMenuRef}
                    srtInputRef={srtInputRef}
                    onCopyText={copyTextToClipboard}
                    onPatchStyle={patchActiveStyle}
                />
            )}

            {transcribe.errorMsg && (
                <div role="alert" className="tpe-sub-error">
                    {transcribe.errorMsg}
                </div>
            )}
            {importError && (
                <div role="alert" className="tpe-sub-error">
                    {importError}
                </div>
            )}
            {transcribe.noticeMsg && (
                <div role="status" aria-live="polite" className="tpe-hint">
                    {transcribe.noticeMsg}
                </div>
            )}
            {importNotice && (
                <div role="status" aria-live="polite" className="tpe-hint">
                    {importNotice}
                </div>
            )}

            {activeSuggestion && (
                <SubtitleCleanupCard
                    suggestion={activeSuggestion}
                    reviewIdx={clampedReviewIdx}
                    pendingCount={pendingSuggestions.length}
                    cleanupEdit={cleanupEdit}
                    canUndo={undoStack.length > 0}
                    onSeek={seekToMediaTime}
                    onPrev={handlePrevReview}
                    onNext={handleNextReview}
                    onDone={handleDoneReview}
                    onChangeEdit={handleChangeCleanupEdit}
                    onSaveEdit={handleSaveCleanupEdit}
                    onAccept={handleAcceptSuggestion}
                    onKeep={handleKeepSuggestion}
                    onUndo={handleUndo}
                    onRemoveAll={handleRemoveAllFillers}
                />
            )}

            {effectiveSubPanel === 'lines' && searchOpen && subtitles.length > 0 && (
                <div className="tpe-deck-surface tpe-flex-row tpe-sub-search-bar" role="search" aria-label="Search subtitles" onClick={stopEventPropagation}>
                    <SearchIcon className="tpe-sub-search-icon" />
                    <input
                        ref={searchInputRef}
                        type="text"
                        dir="auto"
                        enterKeyHint="search"
                        spellCheck={false}
                        aria-label="Search subtitle text"
                        placeholder="Search word in subtitles..."
                        value={searchQuery}
                        onChange={(e) => handleSearchQueryChange(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                cycleSearchMatch(e.shiftKey ? -1 : 1);
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                closeSearch();
                            }
                        }}
                        className="tpe-sub-search-input"
                    />
                    {normalizedSearchQuery && (
                        <span className="tpe-tabular-nums tpe-sub-search-count" data-empty={searchMatches.length === 0}>
                            {searchMatches.length > 0 ? `${clampedSearchIdx + 1} / ${searchMatches.length}` : "0 / 0"}
                        </span>
                    )}
                    <button
                        type="button"
                        disabled={searchMatches.length === 0}
                        onClick={() => cycleSearchMatch(-1)}
                        className="tpe-mode-btn tpe-icon-btn tpe-sub-search-nav"
                        aria-label="Previous subtitle match"
                        title="Previous match (Shift+Enter)"
                    >
                        ‹
                    </button>
                    <button
                        type="button"
                        disabled={searchMatches.length === 0}
                        onClick={() => cycleSearchMatch(1)}
                        className="tpe-mode-btn tpe-icon-btn tpe-sub-search-nav"
                        aria-label="Next subtitle match"
                        title="Next match (Enter)"
                    >
                        ›
                    </button>
                    <button
                        type="button"
                        onClick={closeSearch}
                        className="tpe-mode-btn tpe-icon-btn tpe-sub-search-nav"
                        aria-label="Close subtitle search"
                        title="Close search (Esc)"
                    >
                        ×
                    </button>
                </div>
            )}

            {effectiveSubPanel === 'lines' && (subtitles.length > 0 || deletedNotice) && (
                <SubtitleRowList
                    segments={subtitles}
                    onUpdateText={handleUpdateSubtitleText}
                    onUpdateTranslation={handleUpdateTranslation}
                    onUpdateTiming={handleUpdateTiming}
                    onRemoveSeg={handleRemoveSubtitle}
                    onSeekMedia={seekToMediaTime}
                    onToggleSpeaker={handleToggleSpeaker}
                    onJoinNext={handleJoinNext}
                    onInsertAdjacent={handleInsertAdjacent}
                    onSplitDual={handleSplitDual}
                    onMergeDual={handleMergeDual}
                    alteredIds={alteredRowIds}
                    onUndoRow={handleUndoRow}
                    deletedNotice={deletedNotice}
                    onUndoDelete={handleUndoDelete}
                    onDismissDelete={handleDismissDelete}
                    focusRowId={focusRowId}
                    onDidFocusRow={handleDidFocusRow}
                    searchMatchIds={searchOpen && normalizedSearchQuery ? searchMatchIds : undefined}
                    activeSearchRowId={activeSearchMatch?.id ?? null}
                    searchScrollNonce={searchScrollNonce}
                />
            )}
        </div>
    );
};
