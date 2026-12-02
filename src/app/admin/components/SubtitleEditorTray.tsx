"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SubtitleSegment, SubtitleFontId, SubtitleBackdropId, SUBTITLE_FONT_OPTIONS, SUBTITLE_BACKDROP_OPTIONS, VideoDraft, clamp, downloadSrtFile, resolveSubtitleFontSize, getMediaSubtitleTimelineTime, joinConsecutiveCues, splitCueToDualSpeaker, createAdjacentSubtitle, mergeDualSpeakerCues, scanSubtitleFillers, round2, type FillerSuggestion } from "@/types/news";
import { SearchIcon } from "@/components/icons/TPEIcons";
import { stopEventPropagation } from "../utils/domUtils";
import { ScrubPillSlider } from "./ScrubPillSlider";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import { SubtitleRowList, type SubtitleDeletedNotice } from "./SubtitleRowList";
import { SubtitleCleanupCard } from "./SubtitleCleanupCard";

type SubtitleSubPanel = 'style' | 'lines' | 'cleanup' | null;

interface SubtitleUndoEntry {
    subtitles: SubtitleSegment[];
    skippedIds: string[];
    reviewIdx: number;
}

interface TraySessionCache {
    undoStack: SubtitleUndoEntry[];
    rowSplitHistory: Record<string, SubtitleSegment[][]>;
    deletedNotice: SubtitleDeletedNotice | null;
}

const MAX_SESSION_CACHE_ENTRIES = 5;

/** Bounded LRU in-memory session cache keyed by videoUrl so closing & reopening Subtitles preserves inline undo state. */
const traySessionCache = new Map<string, TraySessionCache>();

const readSessionCache = (videoUrl: string): TraySessionCache =>
    traySessionCache.get(videoUrl) ?? { undoStack: [], rowSplitHistory: {}, deletedNotice: null };

const writeSessionCache = (videoUrl: string, entry: TraySessionCache): void => {
    traySessionCache.delete(videoUrl);
    traySessionCache.set(videoUrl, entry);
    while (traySessionCache.size > MAX_SESSION_CACHE_ENTRIES) {
        const oldestKey = traySessionCache.keys().next().value;
        if (oldestKey !== undefined) traySessionCache.delete(oldestKey);
        else break;
    }
};

/** Clears cached subtitle undo/split state for a clip (called when a fresh Whisper run completes). */
export const clearSubtitleTraySessionCache = (videoUrl?: string): void => {
    if (videoUrl) traySessionCache.delete(videoUrl);
    else traySessionCache.clear();
};

const POSITION_OPTIONS = [['bottom', 'LOW'], ['middle', 'MID'], ['high', 'HIGH']] as const;
const SUBTITLE_FONT_ENTRIES = Object.entries(SUBTITLE_FONT_OPTIONS) as [SubtitleFontId, { label: string }][];
const SUBTITLE_BACKDROP_ENTRIES = Object.entries(SUBTITLE_BACKDROP_OPTIONS) as [SubtitleBackdropId, { label: string }][];
const EMPTY_SUBTITLES: SubtitleSegment[] = [];

interface SubtitleEditorTrayProps {
    draft: VideoDraft;
    onChange: (d: VideoDraft) => void;
    seekTo: (time: number) => void;
    transcribe: WhisperTranscribeController;
}

/** Inline speech-to-text subtitle generator and live per-line editor. */
export const SubtitleEditorTray: React.FC<SubtitleEditorTrayProps> = React.memo(({
    draft, onChange, seekTo, transcribe,
}) => {
    const [activeSubPanel, setActiveSubPanel] = useState<SubtitleSubPanel>(null);
    const [reviewIdx, setReviewIdx] = useState(0);
    const [skippedIds, setSkippedIds] = useState<string[]>([]);
    const [undoStack, setUndoStack] = useState<SubtitleUndoEntry[]>(() => readSessionCache(draft.videoUrl).undoStack);
    const [rowSplitHistory, setRowSplitHistory] = useState<Record<string, SubtitleSegment[][]>>(() => readSessionCache(draft.videoUrl).rowSplitHistory);
    const [deletedNotice, setDeletedNotice] = useState<SubtitleDeletedNotice | null>(() => readSessionCache(draft.videoUrl).deletedNotice);
    const [cleanupEdit, setCleanupEdit] = useState<{ segmentId: string; text: string } | null>(null);
    const [focusRowId, setFocusRowId] = useState<string | null>(null);
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [searchMatchIdx, setSearchMatchIdx] = useState(0);
    const [searchScrollNonce, setSearchScrollNonce] = useState(0);
    const [copiedTranscript, setCopiedTranscript] = useState(false);
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const subtitles = draft.subtitles ?? EMPTY_SUBTITLES;
    useEffect(() => () => { if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current); }, []);
    const alteredRowIds = useMemo(() => new Set(Object.keys(rowSplitHistory)), [rowSplitHistory]);
    const showSubtitles = draft.showSubtitles !== false;
    const speakerColorOn = draft.subtitleSpeakerColor !== false;

    const allFillerSuggestions = useMemo(() => scanSubtitleFillers(subtitles), [subtitles]);
    const pendingSuggestions = useMemo(
        () => allFillerSuggestions.filter((s) => !skippedIds.includes(s.segmentId)),
        [allFillerSuggestions, skippedIds]
    );
    const effectiveSubPanel: SubtitleSubPanel = activeSubPanel === 'cleanup' && pendingSuggestions.length === 0 ? null : activeSubPanel;
    const isReviewingFillers = effectiveSubPanel === 'cleanup';
    const clampedReviewIdx = pendingSuggestions.length > 0 ? Math.min(reviewIdx, pendingSuggestions.length - 1) : 0;
    const activeSuggestion = isReviewingFillers && pendingSuggestions.length > 0
        ? pendingSuggestions[clampedReviewIdx]
        : undefined;

    const normalizedSearchQuery = searchQuery.trim().toLocaleLowerCase();
    const searchMatches = useMemo(() => {
        if (!normalizedSearchQuery) return [];
        return subtitles.filter((seg) => seg.text.toLocaleLowerCase().includes(normalizedSearchQuery));
    }, [subtitles, normalizedSearchQuery]);
    const searchMatchIds = useMemo(() => new Set(searchMatches.map((m) => m.id)), [searchMatches]);
    const clampedSearchIdx = searchMatches.length > 0 ? Math.min(searchMatchIdx, searchMatches.length - 1) : 0;
    const activeSearchMatch = searchOpen && effectiveSubPanel === 'lines' && searchMatches.length > 0
        ? searchMatches[clampedSearchIdx]
        : undefined;

    const [sessionKey, setSessionKey] = useState(`${draft.videoUrl}::${transcribe.generation}`);
    const [trackedCleanupSubs, setTrackedCleanupSubs] = useState<SubtitleSegment[] | undefined>(draft.subtitles);
    const nextSessionKey = `${draft.videoUrl}::${transcribe.generation}`;
    if (sessionKey !== nextSessionKey) {
        const isVideoSwitch = !sessionKey.startsWith(`${draft.videoUrl}::`);
        const cached = isVideoSwitch
            ? readSessionCache(draft.videoUrl)
            : {
                undoStack: trackedCleanupSubs?.length ? [{ subtitles: trackedCleanupSubs, skippedIds: [], reviewIdx: 0 }] : [],
                rowSplitHistory: {},
                deletedNotice: null,
            };
        setSessionKey(nextSessionKey);
        setTrackedCleanupSubs(draft.subtitles);
        setUndoStack(cached.undoStack);
        setRowSplitHistory(cached.rowSplitHistory);
        setDeletedNotice(cached.deletedNotice);
        setSkippedIds([]);
        setReviewIdx(0);
        setCleanupEdit(null);
        setSearchOpen(false);
        setSearchQuery("");
        setSearchMatchIdx(0);
    } else if (draft.subtitles !== trackedCleanupSubs) {
        setTrackedCleanupSubs(draft.subtitles);
        if (undoStack.length > 0) setUndoStack([]);
        const liveIds = new Set((draft.subtitles || []).map((s) => s.id));
        const histKeys = Object.keys(rowSplitHistory);
        if (histKeys.some((k) => !liveIds.has(k) && k !== deletedNotice?.segment.id)) {
            const pruned: Record<string, SubtitleSegment[][]> = {};
            for (const k of histKeys) if (liveIds.has(k) || k === deletedNotice?.segment.id) pruned[k] = rowSplitHistory[k]!;
            setRowSplitHistory(pruned);
        }
    }

    const latestRef = useRef({ draft, onChange, seekTo, undoStack, skippedIds, clampedReviewIdx, rowSplitHistory, deletedNotice, pendingSuggestions, cleanupEdit });
    useLayoutEffect(() => {
        latestRef.current = { draft, onChange, seekTo, undoStack, skippedIds, clampedReviewIdx, rowSplitHistory, deletedNotice, pendingSuggestions, cleanupEdit };
    });

    useEffect(() => {
        if (!draft.videoUrl) return;
        writeSessionCache(draft.videoUrl, { undoStack, rowSplitHistory, deletedNotice });
    }, [draft.videoUrl, undoStack, rowSplitHistory, deletedNotice]);

    const seekToMediaTime = useCallback((mediaStart: number) => {
        const { draft: latestDraft, seekTo: seek } = latestRef.current;
        seek(getMediaSubtitleTimelineTime(latestDraft, mediaStart));
    }, []);

    const handleUpdateSubtitleText = useCallback((id: string, text: string) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        commit({ ...latestDraft, subtitles: allSubs.map((s) => (s.id === id ? { ...s, text } : s)) });
    }, []);

    const handleUpdateTiming = useCallback((id: string, field: 'start' | 'end', nextSec: number) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const maxDur = latestDraft.videoDuration && latestDraft.videoDuration > 0 ? latestDraft.videoDuration : undefined;
        let changed = false;
        const updated = allSubs.map((s) => {
            if (s.id !== id) return s;
            if (field === 'start') {
                const startCap = maxDur ? Math.max(0, maxDur - 0.1) : undefined;
                const start = round2(startCap !== undefined ? clamp(nextSec, 0, startCap) : Math.max(0, nextSec));
                const rawEnd = Math.max(start + 0.1, s.end);
                const end = round2(maxDur ? Math.min(maxDur, rawEnd) : rawEnd);
                if (start === s.start && end === s.end) return s;
                changed = true;
                return { ...s, start, end };
            }
            const rawEnd = Math.max(s.start + 0.1, Math.max(0, nextSec));
            const end = round2(maxDur ? Math.min(maxDur, rawEnd) : rawEnd);
            if (end === s.end) return s;
            changed = true;
            return { ...s, end };
        });
        if (!changed) return;
        commit({ ...latestDraft, subtitles: updated.toSorted((a, b) => a.start - b.start) });
    }, []);

    const handleInsertAdjacent = useCallback((id: string, position: 'above' | 'below') => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const inserted = createAdjacentSubtitle(allSubs, idx, position, latestDraft.videoDuration);
        const insertAt = position === 'above' ? idx : idx + 1;
        setFocusRowId(inserted.id);
        const nextSubs = [...allSubs.slice(0, insertAt), inserted, ...allSubs.slice(insertAt)]
            .toSorted((a, b) => a.start - b.start);
        commit({ ...latestDraft, subtitles: nextSubs });
    }, []);

    const handleSplitDual = useCallback((id: string) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const original = allSubs[idx]!;
        setRowSplitHistory((prev) => ({ ...prev, [id]: [...(prev[id] ?? []), [original]] }));
        const split = splitCueToDualSpeaker(original);
        setFocusRowId(id);
        commit({ ...latestDraft, subtitles: [...allSubs.slice(0, idx), split, ...allSubs.slice(idx + 1)] });
    }, []);

    const handleDidFocusRow = useCallback(() => setFocusRowId(null), []);

    const pushUndo = useCallback((subs: SubtitleSegment[]) => {
        const { skippedIds: sk, clampedReviewIdx: idx } = latestRef.current;
        setUndoStack((prev) => [...prev.slice(-9), { subtitles: subs, skippedIds: sk, reviewIdx: idx }]);
    }, []);

    const handleRemoveSubtitle = useCallback((id: string) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0) return;
        setDeletedNotice({ index: idx, segment: allSubs[idx]! });
        commit({ ...latestDraft, subtitles: allSubs.filter((s) => s.id !== id) });
    }, []);

    const handleUndoDelete = useCallback(() => {
        const { draft: latestDraft, onChange: commit, deletedNotice: notice } = latestRef.current;
        if (!notice) return;
        const allSubs = latestDraft.subtitles || [];
        setDeletedNotice(null);
        if (allSubs.some((s) => s.id === notice.segment.id)) return;
        const at = clamp(notice.index, 0, allSubs.length);
        const nextSubs = [...allSubs.slice(0, at), notice.segment, ...allSubs.slice(at)]
            .toSorted((a, b) => a.start - b.start);
        commit({ ...latestDraft, subtitles: nextSubs });
    }, []);

    const handleDismissDelete = useCallback(() => setDeletedNotice(null), []);

    const handleToggleSpeaker = useCallback((id: string) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        commit({ ...latestDraft, subtitles: allSubs.map((s) => (s.id === id ? { ...s, speaker: s.speaker === 2 ? 1 : 2 } : s)) });
    }, []);

    const combineWithNext = useCallback((id: string, combine: (a: SubtitleSegment, b: SubtitleSegment) => SubtitleSegment) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0 || idx + 1 >= allSubs.length) return;
        const first = allSubs[idx]!;
        const second = allSubs[idx + 1]!;
        setRowSplitHistory((prev) => ({ ...prev, [id]: [...(prev[id] ?? []), [first, second]] }));
        commit({ ...latestDraft, subtitles: [...allSubs.slice(0, idx), combine(first, second), ...allSubs.slice(idx + 2)] });
    }, []);

    const handleJoinNext = useCallback((id: string) => combineWithNext(id, joinConsecutiveCues), [combineWithNext]);
    const handleMergeDual = useCallback((id: string) => combineWithNext(id, mergeDualSpeakerCues), [combineWithNext]);

    const handleUndoRow = useCallback((id: string) => {
        const { draft: latestDraft, onChange: commit, rowSplitHistory: hist } = latestRef.current;
        const stack = hist[id];
        if (!stack?.length) return;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const restored = stack[stack.length - 1]!;
        const remaining = stack.slice(0, -1);
        setRowSplitHistory((prev) => {
            const next = { ...prev };
            if (remaining.length) next[id] = remaining;
            else delete next[id];
            return next;
        });
        const nextSubs = [...allSubs.slice(0, idx), ...restored, ...allSubs.slice(idx + 1)]
            .toSorted((a, b) => a.start - b.start);
        commit({ ...latestDraft, subtitles: nextSubs });
    }, []);

    const dropRowHistoryKey = (id: string) =>
        setRowSplitHistory((prev) => {
            if (!(id in prev)) return prev;
            const next = { ...prev };
            delete next[id];
            return next;
        });

    const handleUndo = useCallback(() => {
        const { draft: latestDraft, onChange: commit, undoStack: stack } = latestRef.current;
        if (!stack.length) return;
        const entry = stack[stack.length - 1]!;
        setTrackedCleanupSubs(entry.subtitles);
        setUndoStack(stack.slice(0, -1));
        setSkippedIds(entry.skippedIds);
        setReviewIdx(entry.reviewIdx);
        setCleanupEdit(null);
        setDeletedNotice(null);
        setRowSplitHistory({});
        commit({ ...latestDraft, subtitles: entry.subtitles });
    }, []);

    const openFillerReview = () => {
        if (!allFillerSuggestions.length) return;
        setSkippedIds([]);
        setReviewIdx(0);
        setCleanupEdit(null);
        setActiveSubPanel('cleanup');
        seekToMediaTime(allFillerSuggestions[0]!.start);
    };

    const advanceReview = useCallback((nextList: FillerSuggestion[], nextIndex: number) => {
        setCleanupEdit(null);
        if (!nextList.length) { setActiveSubPanel(null); return; }
        const clamped = ((nextIndex % nextList.length) + nextList.length) % nextList.length;
        setReviewIdx(clamped);
        seekToMediaTime(nextList[clamped]!.start);
    }, [seekToMediaTime]);

    const commitCleanupStep = useCallback((segmentId: string, nextSubs: SubtitleSegment[] | null, skipId?: boolean) => {
        const { draft: latestDraft, onChange: commit, pendingSuggestions: pending, clampedReviewIdx: curIdx } = latestRef.current;
        pushUndo(latestDraft.subtitles || []);
        if (nextSubs) {
            setTrackedCleanupSubs(nextSubs);
            setDeletedNotice(null);
            dropRowHistoryKey(segmentId);
            commit({ ...latestDraft, subtitles: nextSubs });
        }
        if (skipId) setSkippedIds((prev) => (prev.includes(segmentId) ? prev : [...prev, segmentId]));
        const remaining = pending.filter((item) => item.segmentId !== segmentId);
        advanceReview(remaining, Math.min(curIdx, Math.max(0, remaining.length - 1)));
    }, [advanceReview, pushUndo]);

    const handlePrevReview = useCallback(() => {
        advanceReview(latestRef.current.pendingSuggestions, latestRef.current.clampedReviewIdx - 1);
    }, [advanceReview]);

    const handleNextReview = useCallback(() => {
        advanceReview(latestRef.current.pendingSuggestions, latestRef.current.clampedReviewIdx + 1);
    }, [advanceReview]);

    const handleDoneReview = useCallback(() => {
        setCleanupEdit(null);
        setActiveSubPanel(null);
    }, []);

    const handleAcceptSuggestion = useCallback((s: FillerSuggestion) => {
        const allSubs = latestRef.current.draft.subtitles || [];
        const nextSubs = s.afterText
            ? allSubs.map((seg) => (seg.id === s.segmentId ? { ...seg, text: s.afterText } : seg))
            : allSubs.filter((seg) => seg.id !== s.segmentId);
        commitCleanupStep(s.segmentId, nextSubs);
    }, [commitCleanupStep]);

    const handleKeepSuggestion = useCallback((s: FillerSuggestion) => {
        commitCleanupStep(s.segmentId, null, true);
    }, [commitCleanupStep]);

    const handleSaveCleanupEdit = useCallback((s: FillerSuggestion) => {
        const edit = latestRef.current.cleanupEdit;
        if (!edit || edit.segmentId !== s.segmentId) return;
        const trimmed = edit.text.trim();
        const allSubs = latestRef.current.draft.subtitles || [];
        const nextSubs = trimmed
            ? allSubs.map((seg) => (seg.id === s.segmentId ? { ...seg, text: trimmed } : seg))
            : allSubs.filter((seg) => seg.id !== s.segmentId);
        commitCleanupStep(s.segmentId, nextSubs, true);
    }, [commitCleanupStep]);

    const handleRemoveAllFillers = useCallback(() => {
        const { draft: latestDraft, onChange: commit, pendingSuggestions: pending } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        pushUndo(allSubs);
        const byId = new Map(pending.map((s) => [s.segmentId, s.afterText]));
        const nextSubs = allSubs
            .map((seg) => (byId.has(seg.id) ? { ...seg, text: byId.get(seg.id)! } : seg))
            .filter((seg) => seg.text.trim().length > 0);
        setTrackedCleanupSubs(nextSubs);
        setDeletedNotice(null);
        setRowSplitHistory({});
        commit({ ...latestDraft, subtitles: nextSubs });
        setCleanupEdit(null);
        setActiveSubPanel(null);
    }, [pushUndo]);

    const handleFontSizeChange = useCallback((v: number) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        if (v !== resolveSubtitleFontSize(latestDraft)) commit({ ...latestDraft, subtitleFontSize: v });
    }, []);

    const closeSearch = () => {
        setSearchOpen(false);
        setSearchQuery("");
        setSearchMatchIdx(0);
    };

    const scheduleFocus = useSafeRaf();
    const handleToggleSearch = () => {
        if (searchOpen && effectiveSubPanel === 'lines') {
            closeSearch();
            return;
        }
        setActiveSubPanel('lines');
        setSearchOpen(true);
        scheduleFocus(() => { searchInputRef.current?.focus(); searchInputRef.current?.select(); });
    };

    const handleSearchQueryChange = (nextVal: string) => {
        setSearchQuery(nextVal);
        setSearchMatchIdx(0);
        const q = nextVal.trim().toLocaleLowerCase();
        if (!q) return;
        const first = subtitles.find((seg) => seg.text.toLocaleLowerCase().includes(q));
        if (first) {
            setSearchScrollNonce((n) => n + 1);
            seekToMediaTime(first.start);
        }
    };

    const cycleSearchMatch = (delta: 1 | -1) => {
        if (!searchMatches.length) return;
        const nextIdx = (clampedSearchIdx + delta + searchMatches.length) % searchMatches.length;
        setSearchMatchIdx(nextIdx);
        setSearchScrollNonce((n) => n + 1);
        seekToMediaTime(searchMatches[nextIdx]!.start);
    };

    const ccSize = resolveSubtitleFontSize(draft);

    return (
        <div className="tpe-flex-col tpe-sub-tray">
            {/* Compact 1-Row Sub-Tab Bar matching MotionControlDeck */}
            <div className="tpe-flex-row tpe-sub-strip">
                {subtitles.length === 0 ? (
                    <div className="tpe-nested-action-row tpe-nested-capsule">
                        <button
                            type="button"
                            disabled={!draft.videoUrl || transcribe.isTranscribing}
                            onClick={transcribe.startTranscribe}
                            className="tpe-mode-btn tpe-nested-action tpe-tabular-nums tpe-sub-gen-btn"
                            data-busy={transcribe.isTranscribing}
                            title="Detect speech with local Whisper and generate editable subtitles"
                        >
                            {transcribe.isTranscribing
                                ? `TRANSCRIBING ${transcribe.progress ? `${transcribe.progress.percent}%` : ""}...`
                                : "AUTO-GENERATE SUBTITLES"}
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
                            title="Caption on/off, placement, font, backdrop, size, speaker color & transcript export"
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
                        {allFillerSuggestions.length > 0 && (
                            <button
                                type="button"
                                aria-expanded={isReviewingFillers}
                                onClick={() => (isReviewingFillers ? setActiveSubPanel(null) : openFillerReview())}
                                className="tpe-mode-btn tpe-nested-action tpe-tabular-nums"
                                data-active={isReviewingFillers}
                                title="Step through detected fillers/adlibs (erm, uh, you know, stutters) and approve or keep each one"
                            >
                                CLEANUP ({allFillerSuggestions.length})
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
                <div className="tpe-deck-surface tpe-flex-col tpe-sub-style-deck" role="region" aria-label="Subtitle style options">
                    <div className="tpe-flex-row tpe-sub-style-row">
                        <div role="group" aria-label="Subtitle vertical position" className="tpe-mode-cluster tpe-sub-cluster" title="Lower-third vertical placement">
                            {POSITION_OPTIONS.map(([pos, lbl]) => {
                                const active = (draft.subtitlePosition || 'bottom') === pos;
                                return (
                                    <button
                                        key={pos}
                                        type="button"
                                        aria-pressed={active}
                                        onClick={() => { if (!active) onChange({ ...draft, subtitlePosition: pos }); }}
                                        className="tpe-mode-btn tpe-sub-pos-btn"
                                        data-active={active}
                                    >
                                        {lbl}
                                    </button>
                                );
                            })}
                        </div>

                        <select
                            aria-label="Caption font family"
                            title="Caption font family"
                            value={draft.subtitleFont || 'plus-jakarta'}
                            onChange={(e) => onChange({ ...draft, subtitleFont: e.target.value as SubtitleFontId })}
                            className="tpe-select"
                        >
                            {SUBTITLE_FONT_ENTRIES.map(([id, opt]) => (
                                <option key={id} value={id} className="tpe-sub-select-opt">{opt.label}</option>
                            ))}
                        </select>

                        <select
                            aria-label="Caption backdrop style"
                            title="Caption backdrop style"
                            value={draft.subtitleBackdrop || 'pill'}
                            onChange={(e) => onChange({ ...draft, subtitleBackdrop: e.target.value as SubtitleBackdropId })}
                            className="tpe-select"
                        >
                            {SUBTITLE_BACKDROP_ENTRIES.map(([id, opt]) => (
                                <option key={id} value={id} className="tpe-sub-select-opt">{opt.label}</option>
                            ))}
                        </select>

                        <ScrubPillSlider
                            label="SIZE"
                            value={ccSize}
                            min={18}
                            max={56}
                            unit="px"
                            accentColor="var(--ui-accent)"
                            width="88px"
                            height="20px"
                            title="Drag or click to set caption font size (18–56px)"
                            onChange={handleFontSizeChange}
                        />
                    </div>

                    <div className="tpe-mode-cluster tpe-sub-action-cluster">
                        <button
                            type="button"
                            aria-pressed={speakerColorOn}
                            onClick={() => onChange({ ...draft, subtitleSpeakerColor: !speakerColorOn })}
                            className="tpe-mode-btn tpe-sub-cc-btn"
                            data-active={speakerColorOn}
                            title="Toggle Speaker 2 accent color (Gold vs Monochrome White)"
                        >
                            S2: {speakerColorOn ? "GOLD" : "MONO"}
                        </button>
                        <button
                            type="button"
                            disabled={!draft.videoUrl || transcribe.isTranscribing}
                            data-busy={transcribe.isTranscribing || undefined}
                            onClick={transcribe.startTranscribe}
                            className="tpe-mode-btn tpe-sub-util-btn"
                            title="Re-run Whisper transcription"
                        >
                            {transcribe.isTranscribing ? "RUNNING..." : "RE-RUN"}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                try {
                                    void navigator.clipboard?.writeText(subtitles.map((s) => s.text).join(' '))
                                        ?.then(() => {
                                            setCopiedTranscript(true);
                                            if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                                            copyTimerRef.current = setTimeout(() => setCopiedTranscript(false), 1200);
                                        })
                                        ?.catch(() => {});
                                } catch { /* clipboard unavailable on insecure LAN origins */ }
                            }}
                            className="tpe-mode-btn tpe-sub-util-btn"
                            data-active={copiedTranscript || undefined}
                            title="Copy full transcript text"
                        >
                            {copiedTranscript ? "COPIED" : "COPY"}
                        </button>
                        <button type="button" onClick={() => downloadSrtFile(draft)} className="tpe-mode-btn tpe-sub-util-btn" title="Download .SRT file">
                            .SRT
                        </button>
                        <button
                            type="button"
                            aria-pressed={showSubtitles}
                            onClick={() => onChange({ ...draft, showSubtitles: !showSubtitles })}
                            className="tpe-mode-btn tpe-sub-cc-btn"
                            data-active={showSubtitles}
                            title="Toggle captions on/off globally"
                        >
                            CC: {showSubtitles ? "ON" : "OFF"}
                        </button>
                    </div>
                </div>
            )}

            {transcribe.errorMsg && (
                <div role="alert" className="tpe-sub-error">
                    {transcribe.errorMsg}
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
                    onChangeEdit={setCleanupEdit}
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
                                e.nativeEvent.stopImmediatePropagation();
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
});

SubtitleEditorTray.displayName = "SubtitleEditorTray";
