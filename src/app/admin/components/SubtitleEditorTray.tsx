"use client";

import React, { useEffect, useRef, useState } from "react";
import {
    type SubtitleSegment, type VideoDraft,
    SUBTITLE_FONT_OPTIONS, downloadSourceSrtFile, downloadSrtFile,
    getActiveSceneAtTime, getMediaSubtitleTimelineTime, getPrimarySubtitleTrack, getSceneRoleLabel,
    hasTranslationsInSubtitles, hasUrduScriptInSubtitles, isCustomVideoScene, isUrduFontId, joinConsecutiveCues, mergeDualSpeakerCues, parseSrtContent, resolveSceneSubtitleOwner, resolveSubtitleFontSize,
    scanSubtitleFillers, type FillerSuggestion, type TranscribeLanguageMode,
} from "@/types/news";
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
import { hidePopover, useNativePopover } from "./EditorialTools";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import { SubtitleStyleDeck, type SubtitleStylePatch } from "./SubtitleStyleDeck";
import { SubtitleRowList } from "./SubtitleRowList";
import { SubtitleCleanupCard } from "./SubtitleCleanupCard";
import { SubtitleTrackHeaderBar } from "./SubtitleTrackHeaderBar";

type SubtitleSubPanel = "style" | "lines" | "cleanup" | null;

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

interface SubtitleEditorTrayProps {
    draft: VideoDraft;
    activeDisplayTime?: number;
    isVisible?: boolean;
    onChange: (d: VideoDraft, options?: { immediate?: boolean }) => void;
    onUndo?: () => void;
    canUndo?: boolean;
    seekTo: (time: number) => void;
    transcribe: WhisperTranscribeController;
}

/** Inline speech-to-text subtitle generator and live per-line editor using global studio Undo/Redo. */
export const SubtitleEditorTray: React.FC<SubtitleEditorTrayProps> = ({
    draft, activeDisplayTime, isVisible = true, onChange, onUndo, canUndo = false, seekTo, transcribe,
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

    const [lang, setLang] = useState<TranscribeLanguageMode | null>(null);
    const [activeSubPanel, setActiveSubPanel] = useState<SubtitleSubPanel>(null);
    const [search, setSearch] = useState({ open: false, query: "", matchIdx: 0, scrollNonce: 0 });
    const [cleanupReview, setCleanupReview] = useState<{
        idx: number;
        skippedIds: string[];
        edit: { segmentId: string; text: string } | null;
    }>({ idx: 0, skippedIds: [], edit: null });
    const [status, setStatus] = useState<{ copied: boolean; importError: string | null; importNotice: string | null }>({
        copied: false,
        importError: null,
        importNotice: null,
    });
    const [focusRowId, setFocusRowId] = useState<string | null>(null);

    const trackData = getPrimarySubtitleTrack(draft);
    const subtitles = activeCustomScene ? (activeCustomScene.subtitles ?? EMPTY_SUBTITLES) : (draft.subtitles ?? EMPTY_SUBTITLES);
    const scopedIsUrdu = hasUrduScriptInSubtitles(subtitles) || isUrduFontId(draft.subtitleFont);
    const scopedHasTranslations = hasTranslationsInSubtitles(subtitles);
    const defaultLang: TranscribeLanguageMode = scopedIsUrdu ? "ur" : "en";
    const activeLang: TranscribeLanguageMode = lang ?? defaultLang;
    const setActiveLang = (mode: TranscribeLanguageMode) => {
        setLang(mode);
        if (subtitles.length === 0) {
            const styled = applyTrackLanguageStyle(draft, mode);
            if (styled !== draft) onChange(styled, { immediate: true });
        }
    };

    const scopeMediaUrl = activeCustomScene ? (activeCustomScene.mediaUrl ?? "") : draft.videoUrl;
    const scopeLabel = activeCustomEntry ? getSceneRoleLabel(scenes, activeCustomEntry.idx) : "MASTER";
    const sessionKey = `${activeCustomScene ? activeCustomScene.id : "master"}::${scopeMediaUrl}::${transcribe.generation}`;
    const [prevSessionKey, setPrevSessionKey] = useState(sessionKey);
    if (sessionKey !== prevSessionKey) {
        setPrevSessionKey(sessionKey);
        setCleanupReview({ idx: 0, skippedIds: [], edit: null });
        setSearch({ open: false, query: "", matchIdx: 0, scrollNonce: 0 });
        setStatus((s) => (s.importError || s.importNotice ? { ...s, importError: null, importNotice: null } : s));
        setFocusRowId(null);
    }

    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const srtInputRef = useRef<HTMLInputElement | null>(null);
    const srtMenuRef = useRef<HTMLDivElement>(null);
    const srtPop = useNativePopover();

    useEffect(() => {
        if (!status.copied) return;
        const id = setTimeout(() => setStatus((s) => ({ ...s, copied: false })), 1200);
        return () => clearTimeout(id);
    }, [status.copied]);

    const copyTextToClipboard = (text: string) => {
        writeClipboardSafe(text, () => setStatus((s) => ({ ...s, copied: true })));
        srtPop.hide();
    };

    const patchActiveSubtitles = (
        nextSubs: SubtitleSegment[],
        opts?: { enableTrack?: boolean; preferredLang?: TranscribeLanguageMode; immediate?: boolean }
    ) => {
        onChange(
            applySubtitleTrackSegments(draft, subtitles, nextSubs, {
                activeCustomEntry,
                enableTrack: opts?.enableTrack,
                preferredLang: opts?.preferredLang,
            }),
            opts?.immediate ? { immediate: true } : undefined
        );
    };

    const patchActiveStyle = (patch: SubtitleStylePatch) => {
        onChange(applySubtitleTrackStyle(draft, patch));
    };

    const handleImportSrtFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const input = e.currentTarget;
        const file = input.files?.[0];
        if (!file) return;
        const parsed = await readAndParseSrtFile(file);
        input.value = "";
        if (!parsed.ok) {
            setStatus((s) => ({ ...s, importError: parsed.error, importNotice: null }));
            return;
        }
        setStatus((s) => ({
            ...s,
            importError: null,
            importNotice: `Imported ${parsed.segments.length} cue${parsed.segments.length === 1 ? "" : "s"} into ${scopeLabel}`,
        }));
        setCleanupReview({ idx: 0, skippedIds: [], edit: null });
        patchActiveSubtitles(parsed.segments, { enableTrack: true, immediate: true });
    };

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
    const pendingSuggestions = allCleanupSuggestions.filter((s) => !cleanupReview.skippedIds.includes(s.segmentId));
    const effectiveSubPanel: SubtitleSubPanel = activeSubPanel === 'cleanup' && pendingSuggestions.length === 0 ? null : activeSubPanel;
    const isReviewingFillers = effectiveSubPanel === 'cleanup';
    const clampedReviewIdx = pendingSuggestions.length > 0 ? Math.min(cleanupReview.idx, pendingSuggestions.length - 1) : 0;
    const activeSuggestion = isReviewingFillers && pendingSuggestions.length > 0
        ? pendingSuggestions[clampedReviewIdx]
        : undefined;

    const normalizedSearchQuery = search.query.trim().toLocaleLowerCase();
    const searchMatches = normalizedSearchQuery
        ? subtitles.filter((seg) => seg.text.toLocaleLowerCase().includes(normalizedSearchQuery))
        : [];
    const searchMatchIds = new Set(searchMatches.map((m) => m.id));
    const clampedSearchIdx = searchMatches.length > 0 ? Math.min(search.matchIdx, searchMatches.length - 1) : 0;
    const activeSearchMatch = search.open && effectiveSubPanel === 'lines' && searchMatches.length > 0
        ? searchMatches[clampedSearchIdx]
        : undefined;

    const seekToMediaTime = (mediaStart: number) => {
        seekTo(getMediaSubtitleTimelineTime(draft, mediaStart, activeCustomScene?.id ?? null));
    };

    const maxActiveDur = activeCustomScene ? activeCustomScene.mediaDuration : draft.videoDuration;
    const handleUpdateTiming = (id: string, field: 'start' | 'end', nextSec: number) => {
        const nextSubs = updateCueTiming(subtitles, id, field, nextSec, maxActiveDur);
        if (nextSubs) patchActiveSubtitles(nextSubs, { immediate: true });
    };

    const handleInsertAdjacent = (id: string, position: 'above' | 'below') => {
        const result = insertAdjacentCue(subtitles, id, position, maxActiveDur);
        if (!result) return;
        setFocusRowId(result.inserted.id);
        patchActiveSubtitles(result.nextSegments, { immediate: true });
    };

    const handleSplitDual = (id: string) => {
        const nextSubs = splitCueDualAt(subtitles, id);
        if (!nextSubs) return;
        setFocusRowId(id);
        patchActiveSubtitles(nextSubs, { immediate: true });
    };

    const handleRemoveSubtitle = (id: string) => {
        patchActiveSubtitles(subtitles.filter((s) => s.id !== id), { immediate: true });
    };

    const combineWithNext = (id: string, combine: (a: SubtitleSegment, b: SubtitleSegment) => SubtitleSegment) => {
        const nextSubs = combineCueWithNext(subtitles, id, combine);
        if (nextSubs) patchActiveSubtitles(nextSubs, { immediate: true });
    };

    const openFillerReview = () => {
        if (!allCleanupSuggestions.length) return;
        setActiveSubPanel("cleanup");
        setCleanupReview({ idx: 0, skippedIds: [], edit: null });
        seekToMediaTime(allCleanupSuggestions[0]!.start);
    };

    const advanceReview = (nextList: FillerSuggestion[], nextIndex: number) => {
        if (!nextList.length) {
            setActiveSubPanel(null);
            setCleanupReview((r) => ({ ...r, idx: 0, edit: null }));
            return;
        }
        const clamped = ((nextIndex % nextList.length) + nextList.length) % nextList.length;
        setCleanupReview((r) => ({ ...r, idx: clamped, edit: null }));
        seekToMediaTime(nextList[clamped]!.start);
    };

    const commitCleanupStep = (segmentId: string, nextSubs: SubtitleSegment[] | null, skipId?: boolean) => {
        const remaining = pendingSuggestions.filter((item) => item.segmentId !== segmentId);
        const rawIdx = Math.min(clampedReviewIdx, Math.max(0, remaining.length - 1));
        const hasRemaining = remaining.length > 0;
        const nextIdx = hasRemaining ? ((rawIdx % remaining.length) + remaining.length) % remaining.length : 0;
        setCleanupReview((r) => ({
            idx: nextIdx,
            skippedIds: skipId ? [...r.skippedIds, segmentId] : r.skippedIds,
            edit: null,
        }));
        if (!hasRemaining) setActiveSubPanel(null);
        if (nextSubs) patchActiveSubtitles(nextSubs, { immediate: true });
        if (hasRemaining) seekToMediaTime(remaining[nextIdx]!.start);
    };

    const handleAcceptSuggestion = (s: FillerSuggestion) => {
        const nextSubs = s.afterText
            ? subtitles.map((seg) => (seg.id === s.segmentId ? { ...seg, text: s.afterText } : seg))
            : subtitles.filter((seg) => seg.id !== s.segmentId);
        commitCleanupStep(s.segmentId, nextSubs);
    };

    const handleSaveCleanupEdit = (s: FillerSuggestion) => {
        const edit = cleanupReview.edit;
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
        setActiveSubPanel(null);
        setCleanupReview((r) => ({ ...r, idx: 0, edit: null }));
        patchActiveSubtitles(nextSubs, { immediate: true });
    };

    const closeSearch = () => setSearch((s) => ({ ...s, open: false }));
    const scheduleFocus = useSafeRaf();
    const handleToggleSearch = () => {
        if (search.open && effectiveSubPanel === 'lines') {
            closeSearch();
            return;
        }
        setActiveSubPanel("lines");
        setSearch((s) => ({ ...s, open: true }));
        scheduleFocus(() => { searchInputRef.current?.focus(); searchInputRef.current?.select(); });
    };

    const handleSearchQueryChange = (nextVal: string) => {
        const q = nextVal.trim().toLocaleLowerCase();
        const first = q ? subtitles.find((seg) => seg.text.toLocaleLowerCase().includes(q)) : undefined;
        setSearch((s) => ({ ...s, query: nextVal, matchIdx: 0, scrollNonce: first ? s.scrollNonce + 1 : s.scrollNonce }));
        if (first) seekToMediaTime(first.start);
    };

    const cycleSearchMatch = (delta: 1 | -1) => {
        if (!searchMatches.length) return;
        const nextIdx = (clampedSearchIdx + delta + searchMatches.length) % searchMatches.length;
        setSearch((s) => ({ ...s, matchIdx: nextIdx, scrollNonce: s.scrollNonce + 1 }));
        seekToMediaTime(searchMatches[nextIdx]!.start);
    };

    const ratio = draft.aspectRatio;
    const masterTotalCount = draft.subtitles?.length ?? 0;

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
                subtitlesLength={subtitles.length}
                isTranscribing={transcribe.isTranscribing}
                activeLang={activeLang}
                onSelectScope={setSelectedScope}
                onSelectLang={setActiveLang}
            />
            <div className="tpe-flex-row tpe-sub-strip">
                {subtitles.length === 0 ? (
                    <div className="tpe-nested-action-row tpe-nested-capsule">
                        <button
                            type="button"
                            disabled={!scopeMediaUrl || transcribe.isTranscribing}
                            onClick={() => transcribe.startTranscribe(activeCustomScene?.id ?? null, { language: activeLang })}
                            className="tpe-mode-btn tpe-nested-action tpe-tabular-nums tpe-sub-gen-btn"
                            data-busy={transcribe.isTranscribing}
                            title={`Detect speech with local Whisper on ${scopeLabel}`}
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
                            title={`Import a source-timed .SRT subtitle file for ${scopeLabel}`}
                        >
                            IMPORT .SRT
                        </button>
                    </div>
                ) : (
                    <div className="tpe-nested-action-row tpe-nested-capsule" role="group" aria-label="Subtitle sections">
                        <button
                            type="button"
                            aria-expanded={effectiveSubPanel === 'style'}
                            onClick={() => setActiveSubPanel((p) => (p === 'style' ? null : 'style'))}
                            className="tpe-mode-btn tpe-nested-action"
                            data-active={effectiveSubPanel === 'style'}
                            title="Caption on/off, placement, font, backdrop, size & speaker colour"
                        >
                            {showSubtitles ? "STYLE" : "STYLE · OFF"}
                        </button>
                        <button
                            type="button"
                            aria-expanded={effectiveSubPanel === 'lines'}
                            onClick={() => setActiveSubPanel((p) => (p === 'lines' ? null : 'lines'))}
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
                                onClick={() => (isReviewingFillers ? setActiveSubPanel(null) : openFillerReview())}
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
                            aria-expanded={search.open && effectiveSubPanel === 'lines'}
                            onClick={handleToggleSearch}
                            className="tpe-mode-btn tpe-nested-action tpe-sub-find-btn"
                            data-active={search.open && effectiveSubPanel === 'lines'}
                            title="Search subtitles for a word and cycle through every match"
                        >
                            <SearchIcon width={10} height={10} />
                            FIND
                        </button>
                        <button
                            type="button"
                            popoverTarget={srtPop.popoverId}
                            aria-expanded={srtPop.open}
                            aria-haspopup="menu"
                            style={srtPop.triggerStyle}
                            className="tpe-mode-btn tpe-nested-action"
                            data-active={srtPop.open || status.copied || undefined}
                            title="Copy transcript, export/import .SRT files, or clear subtitles"
                        >
                            {status.copied ? "COPIED ✓" : "SRT ▾"}
                        </button>
                        <div ref={srtMenuRef} id={srtPop.popoverId} popover="auto" data-anchor-pos="top-end" role="menu" aria-label="Subtitle transcript and .SRT actions" style={srtPop.popoverStyle} onToggle={srtPop.onToggle} onClick={stopEventPropagation} className="tpe-popover-surface tpe-flex-col tpe-sub-srt-menu">
                            <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => copyTextToClipboard(subtitles.map((s) => s.text).join(" "))}>Copy Transcript</button>
                            {scopedHasTranslations && <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => copyTextToClipboard(subtitles.map((s) => s.translation?.trim()).filter(Boolean).join(" "))}>Copy Translation</button>}
                            <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSrtFile(draft); hidePopover(srtMenuRef.current); }}>Export Timeline .SRT</button>
                            {scopedHasTranslations && <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSrtFile(draft, { translationOnly: true }); hidePopover(srtMenuRef.current); }}>Export Translation .SRT</button>}
                            <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSourceSrtFile(draft, activeCustomScene?.id ?? null); hidePopover(srtMenuRef.current); }}>Export Source .SRT</button>
                            {scopedHasTranslations && <button type="button" role="menuitem" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { downloadSourceSrtFile(draft, activeCustomScene?.id ?? null, { translationOnly: true }); hidePopover(srtMenuRef.current); }}>Export Translation Source .SRT</button>}
                            <button type="button" role="menuitem" disabled={transcribe.isTranscribing} className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { hidePopover(srtMenuRef.current); srtInputRef.current?.click(); }}>Replace from .SRT…</button>
                            <span aria-hidden="true" className="tpe-sub-srt-sep" />
                            <button type="button" role="menuitem" disabled={transcribe.isTranscribing} data-tone="danger" className="tpe-mode-btn tpe-sub-srt-item" onClick={() => { hidePopover(srtMenuRef.current); setActiveSubPanel(null); patchActiveSubtitles([], { immediate: true }); }}>Clear All Subtitles</button>
                        </div>
                    </div>
                )}
            </div>

            {effectiveSubPanel === 'style' && subtitles.length > 0 && (
                <SubtitleStyleDeck
                    draft={draft}
                    ratio={ratio}
                    trackData={trackData}
                    scopedIsUrdu={scopedIsUrdu}
                    scopedHasTranslations={scopedHasTranslations}
                    onPatchStyle={patchActiveStyle}
                />
            )}

            {transcribe.errorMsg && <div role="alert" className="tpe-sub-error">{transcribe.errorMsg}</div>}
            {status.importError && <div role="alert" className="tpe-sub-error">{status.importError}</div>}
            {transcribe.noticeMsg && <div role="status" aria-live="polite" className="tpe-hint">{transcribe.noticeMsg}</div>}
            {status.importNotice && <div role="status" aria-live="polite" className="tpe-hint">{status.importNotice}</div>}

            {activeSuggestion && (
                <SubtitleCleanupCard
                    suggestion={activeSuggestion}
                    reviewIdx={clampedReviewIdx}
                    pendingCount={pendingSuggestions.length}
                    cleanupEdit={cleanupReview.edit}
                    canUndo={canUndo && Boolean(onUndo)}
                    onSeek={seekToMediaTime}
                    onPrev={() => advanceReview(pendingSuggestions, clampedReviewIdx - 1)}
                    onNext={() => advanceReview(pendingSuggestions, clampedReviewIdx + 1)}
                    onDone={() => { setActiveSubPanel(null); setCleanupReview((r) => ({ ...r, edit: null })); }}
                    onChangeEdit={(edit) => setCleanupReview((r) => ({ ...r, edit }))}
                    onSaveEdit={handleSaveCleanupEdit}
                    onAccept={handleAcceptSuggestion}
                    onKeep={(s) => commitCleanupStep(s.segmentId, null, true)}
                    onUndo={() => onUndo?.()}
                    onRemoveAll={handleRemoveAllFillers}
                />
            )}

            {effectiveSubPanel === 'lines' && search.open && subtitles.length > 0 && (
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
                        value={search.query}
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
                    <button type="button" disabled={searchMatches.length === 0} onClick={() => cycleSearchMatch(-1)} className="tpe-mode-btn tpe-icon-btn tpe-sub-search-nav" aria-label="Previous subtitle match" title="Previous match (Shift+Enter)">‹</button>
                    <button type="button" disabled={searchMatches.length === 0} onClick={() => cycleSearchMatch(1)} className="tpe-mode-btn tpe-icon-btn tpe-sub-search-nav" aria-label="Next subtitle match" title="Next match (Enter)">›</button>
                    <button type="button" onClick={closeSearch} className="tpe-mode-btn tpe-icon-btn tpe-sub-search-nav" aria-label="Close subtitle search" title="Close search (Esc)">×</button>
                </div>
            )}

            {effectiveSubPanel === 'lines' && subtitles.length > 0 && (
                <SubtitleRowList
                    segments={subtitles}
                    onUpdateText={(id, text) => patchActiveSubtitles(updateCueText(subtitles, id, text))}
                    onUpdateTranslation={(id, translation) => patchActiveSubtitles(updateCueTranslation(subtitles, id, translation))}
                    onUpdateTiming={handleUpdateTiming}
                    onRemoveSeg={handleRemoveSubtitle}
                    onSeekMedia={seekToMediaTime}
                    onToggleSpeaker={(id) => patchActiveSubtitles(toggleCueSpeaker(subtitles, id), { immediate: true })}
                    onJoinNext={(id) => combineWithNext(id, joinConsecutiveCues)}
                    onInsertAdjacent={handleInsertAdjacent}
                    onSplitDual={handleSplitDual}
                    onMergeDual={(id) => combineWithNext(id, mergeDualSpeakerCues)}
                    focusRowId={focusRowId}
                    onDidFocusRow={() => setFocusRowId(null)}
                    searchMatchIds={search.open && normalizedSearchQuery ? searchMatchIds : undefined}
                    activeSearchRowId={activeSearchMatch?.id ?? null}
                    searchScrollNonce={search.scrollNonce}
                />
            )}
        </div>
    );
};
