"use client";

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from "react";
import { SubtitleSegment, SubtitleFontId, SubtitleBackdropId, SUBTITLE_FONT_OPTIONS, SUBTITLE_BACKDROP_OPTIONS, VideoDraft, clamp, downloadSrtFile, resolveSubtitleFontSize, getMediaSubtitleTimelineTime, joinConsecutiveCues, splitCueToDualSpeaker, createAdjacentSubtitle, mergeDualSpeakerCues, scanSubtitleFillers, round2, type FillerSuggestion } from "@/types/news";
import { SearchIcon } from "@/components/icons/TPEIcons";
import { stopEventPropagation } from "../utils/domUtils";
import { ScrubPillSlider } from "./ScrubPillSlider";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import { SubtitleRowList, type SubtitleDeletedNotice } from "./SubtitleRowList";
import { SubtitleCleanupCard } from "./SubtitleCleanupCard";

type SubtitleSubPanel = 'style' | 'lines' | 'cleanup' | null;

export interface SubtitleUndoEntry {
    subtitles: SubtitleSegment[];
    skippedIds: string[];
    reviewIdx: number;
}

export interface SubtitleTrayState {
    sessionKey: string;
    trackedCleanupSubs: SubtitleSegment[] | undefined;
    activeSubPanel: SubtitleSubPanel;
    reviewIdx: number;
    skippedIds: string[];
    undoStack: SubtitleUndoEntry[];
    rowSplitHistory: Record<string, SubtitleSegment[][]>;
    deletedNotice: SubtitleDeletedNotice | null;
    cleanupEdit: { segmentId: string; text: string } | null;
    focusRowId: string | null;
    searchOpen: boolean;
    searchQuery: string;
    searchMatchIdx: number;
    searchScrollNonce: number;
    copiedTranscript: boolean;
}

export type SubtitleTrayAction =
    | { type: "SYNC_SESSION"; nextSessionKey: string; videoUrl: string; subtitles: SubtitleSegment[] | undefined }
    | { type: "SET_PANEL"; panel: SubtitleSubPanel }
    | { type: "TOGGLE_PANEL"; panel: Exclude<SubtitleSubPanel, null> }
    | { type: "OPEN_FILLER_REVIEW" }
    | { type: "ADVANCE_REVIEW"; nextReviewIdx: number; hasRemaining: boolean }
    | { type: "DONE_REVIEW" }
    | { type: "SET_CLEANUP_EDIT"; edit: { segmentId: string; text: string } | null }
    | {
        type: "COMMIT_CLEANUP_STEP";
        segmentId: string;
        prevSubs: SubtitleSegment[];
        nextSubs: SubtitleSegment[] | null;
        curIdx: number;
        skipId?: boolean;
        nextReviewIdx: number;
        hasRemaining: boolean;
    }
    | { type: "REMOVE_ALL_FILLERS"; prevSubs: SubtitleSegment[]; nextSubs: SubtitleSegment[]; curIdx: number }
    | { type: "UNDO_CLEANUP" }
    | { type: "SET_FOCUS_ROW"; rowId: string | null }
    | { type: "RECORD_ROW_HISTORY"; id: string; entries: SubtitleSegment[]; focusRowId?: string | null }
    | { type: "POP_ROW_HISTORY"; id: string }
    | { type: "SET_DELETED_NOTICE"; notice: SubtitleDeletedNotice | null }
    | { type: "CLOSE_SEARCH" }
    | { type: "OPEN_SEARCH" }
    | { type: "SET_SEARCH_QUERY"; query: string; scrollOnMatch: boolean }
    | { type: "SET_SEARCH_MATCH_IDX"; idx: number }
    | { type: "SET_COPIED"; copied: boolean };

const pruneRowHistory = (
    rowSplitHistory: Record<string, SubtitleSegment[][]>,
    subtitles: SubtitleSegment[] | undefined,
    deletedNotice: SubtitleDeletedNotice | null
): Record<string, SubtitleSegment[][]> => {
    const histKeys = Object.keys(rowSplitHistory);
    if (!histKeys.length) return rowSplitHistory;
    const liveIds = new Set((subtitles || []).map((s) => s.id));
    if (!histKeys.some((k) => !liveIds.has(k) && k !== deletedNotice?.segment.id)) {
        return rowSplitHistory;
    }
    const pruned: Record<string, SubtitleSegment[][]> = {};
    for (const k of histKeys) {
        if (liveIds.has(k) || k === deletedNotice?.segment.id) pruned[k] = rowSplitHistory[k]!;
    }
    return pruned;
};

export const createInitialSubtitleTrayState = (
    sessionKey: string,
    subtitles: SubtitleSegment[] | undefined
): SubtitleTrayState => ({
    sessionKey,
    trackedCleanupSubs: subtitles,
    activeSubPanel: null,
    reviewIdx: 0,
    skippedIds: [],
    undoStack: [],
    rowSplitHistory: {},
    deletedNotice: null,
    cleanupEdit: null,
    focusRowId: null,
    searchOpen: false,
    searchQuery: "",
    searchMatchIdx: 0,
    searchScrollNonce: 0,
    copiedTranscript: false,
});

export function subtitleTrayReducer(state: SubtitleTrayState, action: SubtitleTrayAction): SubtitleTrayState {
    switch (action.type) {
        case "SYNC_SESSION": {
            if (state.sessionKey !== action.nextSessionKey) {
                const isVideoSwitch = !state.sessionKey.startsWith(`${action.videoUrl}::`);
                return {
                    ...state,
                    sessionKey: action.nextSessionKey,
                    trackedCleanupSubs: action.subtitles,
                    undoStack: !isVideoSwitch && state.trackedCleanupSubs?.length
                        ? [{ subtitles: state.trackedCleanupSubs, skippedIds: [], reviewIdx: 0 }]
                        : [],
                    rowSplitHistory: {},
                    deletedNotice: null,
                    skippedIds: [],
                    reviewIdx: 0,
                    cleanupEdit: null,
                    searchOpen: false,
                    searchQuery: "",
                    searchMatchIdx: 0,
                };
            }
            if (action.subtitles !== state.trackedCleanupSubs) {
                return {
                    ...state,
                    trackedCleanupSubs: action.subtitles,
                    undoStack: state.undoStack.length > 0 ? [] : state.undoStack,
                    rowSplitHistory: pruneRowHistory(state.rowSplitHistory, action.subtitles, state.deletedNotice),
                };
            }
            return state;
        }
        case "SET_PANEL":
            return state.activeSubPanel === action.panel ? state : { ...state, activeSubPanel: action.panel };
        case "TOGGLE_PANEL":
            return { ...state, activeSubPanel: state.activeSubPanel === action.panel ? null : action.panel };
        case "OPEN_FILLER_REVIEW":
            return { ...state, skippedIds: [], reviewIdx: 0, cleanupEdit: null, activeSubPanel: 'cleanup' };
        case "ADVANCE_REVIEW":
            return action.hasRemaining
                ? { ...state, cleanupEdit: null, reviewIdx: action.nextReviewIdx }
                : { ...state, cleanupEdit: null, activeSubPanel: null };
        case "DONE_REVIEW":
            return { ...state, cleanupEdit: null, activeSubPanel: null };
        case "SET_CLEANUP_EDIT":
            return { ...state, cleanupEdit: action.edit };
        case "COMMIT_CLEANUP_STEP": {
            let nextRowHistory = state.rowSplitHistory;
            if (action.nextSubs && action.segmentId in nextRowHistory) {
                const copy = { ...nextRowHistory };
                delete copy[action.segmentId];
                nextRowHistory = copy;
            }
            return {
                ...state,
                undoStack: [...state.undoStack.slice(-9), { subtitles: action.prevSubs, skippedIds: state.skippedIds, reviewIdx: action.curIdx }],
                trackedCleanupSubs: action.nextSubs ?? state.trackedCleanupSubs,
                deletedNotice: action.nextSubs ? null : state.deletedNotice,
                rowSplitHistory: nextRowHistory,
                skippedIds: action.skipId && !state.skippedIds.includes(action.segmentId)
                    ? [...state.skippedIds, action.segmentId]
                    : state.skippedIds,
                cleanupEdit: null,
                activeSubPanel: action.hasRemaining ? state.activeSubPanel : null,
                reviewIdx: action.hasRemaining ? action.nextReviewIdx : state.reviewIdx,
            };
        }
        case "REMOVE_ALL_FILLERS":
            return {
                ...state,
                undoStack: [...state.undoStack.slice(-9), { subtitles: action.prevSubs, skippedIds: state.skippedIds, reviewIdx: action.curIdx }],
                trackedCleanupSubs: action.nextSubs,
                deletedNotice: null,
                rowSplitHistory: {},
                cleanupEdit: null,
                activeSubPanel: null,
            };
        case "UNDO_CLEANUP": {
            const entry = state.undoStack.at(-1);
            if (!entry) return state;
            return {
                ...state,
                undoStack: state.undoStack.slice(0, -1),
                trackedCleanupSubs: entry.subtitles,
                skippedIds: entry.skippedIds,
                reviewIdx: entry.reviewIdx,
                cleanupEdit: null,
                deletedNotice: null,
                rowSplitHistory: {},
            };
        }
        case "SET_FOCUS_ROW":
            return { ...state, focusRowId: action.rowId };
        case "RECORD_ROW_HISTORY": {
            const nextRowHistory = {
                ...state.rowSplitHistory,
                [action.id]: [...(state.rowSplitHistory[action.id] ?? []), action.entries],
            };
            return action.focusRowId !== undefined
                ? { ...state, rowSplitHistory: nextRowHistory, focusRowId: action.focusRowId }
                : { ...state, rowSplitHistory: nextRowHistory };
        }
        case "POP_ROW_HISTORY": {
            const stack = state.rowSplitHistory[action.id];
            if (!stack?.length) return state;
            const remaining = stack.slice(0, -1);
            const nextRowHistory = { ...state.rowSplitHistory };
            if (remaining.length) nextRowHistory[action.id] = remaining;
            else delete nextRowHistory[action.id];
            return { ...state, rowSplitHistory: nextRowHistory };
        }
        case "SET_DELETED_NOTICE":
            return { ...state, deletedNotice: action.notice };
        case "OPEN_SEARCH":
            return { ...state, activeSubPanel: 'lines', searchOpen: true };
        case "CLOSE_SEARCH":
            return { ...state, searchOpen: false, searchQuery: "", searchMatchIdx: 0 };
        case "SET_SEARCH_QUERY":
            return {
                ...state,
                searchQuery: action.query,
                searchMatchIdx: 0,
                searchScrollNonce: action.scrollOnMatch ? state.searchScrollNonce + 1 : state.searchScrollNonce,
            };
        case "SET_SEARCH_MATCH_IDX":
            return { ...state, searchMatchIdx: action.idx, searchScrollNonce: state.searchScrollNonce + 1 };
        case "SET_COPIED":
            return { ...state, copiedTranscript: action.copied };
    }
}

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
    const nextSessionKey = `${draft.videoUrl}::${transcribe.generation}`;
    const [state, dispatch] = useReducer(
        subtitleTrayReducer,
        { sessionKey: nextSessionKey, subtitles: draft.subtitles },
        ({ sessionKey, subtitles: initialSubs }) => createInitialSubtitleTrayState(sessionKey, initialSubs)
    );
    if (state.sessionKey !== nextSessionKey || state.trackedCleanupSubs !== draft.subtitles) {
        dispatch({ type: "SYNC_SESSION", nextSessionKey, videoUrl: draft.videoUrl, subtitles: draft.subtitles });
    }
    const {
        activeSubPanel, reviewIdx, skippedIds, undoStack, rowSplitHistory,
        deletedNotice, cleanupEdit, focusRowId, searchOpen, searchQuery,
        searchMatchIdx, searchScrollNonce, copiedTranscript,
    } = state;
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

    const latestRef = useRef({ draft, onChange, seekTo, state, clampedReviewIdx, pendingSuggestions });
    useLayoutEffect(() => {
        latestRef.current = { draft, onChange, seekTo, state, clampedReviewIdx, pendingSuggestions };
    });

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
        dispatch({ type: "SET_FOCUS_ROW", rowId: inserted.id });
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
        dispatch({ type: "RECORD_ROW_HISTORY", id, entries: [original], focusRowId: id });
        const split = splitCueToDualSpeaker(original);
        commit({ ...latestDraft, subtitles: [...allSubs.slice(0, idx), split, ...allSubs.slice(idx + 1)] });
    }, []);

    const handleDidFocusRow = useCallback(() => dispatch({ type: "SET_FOCUS_ROW", rowId: null }), []);

    const handleRemoveSubtitle = useCallback((id: string) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0) return;
        dispatch({ type: "SET_DELETED_NOTICE", notice: { index: idx, segment: allSubs[idx]! } });
        commit({ ...latestDraft, subtitles: allSubs.filter((s) => s.id !== id) });
    }, []);

    const handleUndoDelete = useCallback(() => {
        const { draft: latestDraft, onChange: commit, state: cur } = latestRef.current;
        const notice = cur.deletedNotice;
        if (!notice) return;
        const allSubs = latestDraft.subtitles || [];
        dispatch({ type: "SET_DELETED_NOTICE", notice: null });
        if (allSubs.some((s) => s.id === notice.segment.id)) return;
        const at = clamp(notice.index, 0, allSubs.length);
        const nextSubs = [...allSubs.slice(0, at), notice.segment, ...allSubs.slice(at)]
            .toSorted((a, b) => a.start - b.start);
        commit({ ...latestDraft, subtitles: nextSubs });
    }, []);

    const handleDismissDelete = useCallback(() => dispatch({ type: "SET_DELETED_NOTICE", notice: null }), []);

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
        dispatch({ type: "RECORD_ROW_HISTORY", id, entries: [first, second] });
        commit({ ...latestDraft, subtitles: [...allSubs.slice(0, idx), combine(first, second), ...allSubs.slice(idx + 2)] });
    }, []);

    const handleJoinNext = useCallback((id: string) => combineWithNext(id, joinConsecutiveCues), [combineWithNext]);
    const handleMergeDual = useCallback((id: string) => combineWithNext(id, mergeDualSpeakerCues), [combineWithNext]);

    const handleUndoRow = useCallback((id: string) => {
        const { draft: latestDraft, onChange: commit, state: cur } = latestRef.current;
        const stack = cur.rowSplitHistory[id];
        if (!stack?.length) return;
        const allSubs = latestDraft.subtitles || [];
        const idx = allSubs.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const restored = stack[stack.length - 1]!;
        dispatch({ type: "POP_ROW_HISTORY", id });
        const nextSubs = [...allSubs.slice(0, idx), ...restored, ...allSubs.slice(idx + 1)]
            .toSorted((a, b) => a.start - b.start);
        commit({ ...latestDraft, subtitles: nextSubs });
    }, []);

    const handleUndo = useCallback(() => {
        const { draft: latestDraft, onChange: commit, state: cur } = latestRef.current;
        const entry = cur.undoStack.at(-1);
        if (!entry) return;
        dispatch({ type: "UNDO_CLEANUP" });
        commit({ ...latestDraft, subtitles: entry.subtitles });
    }, []);

    const openFillerReview = () => {
        if (!allFillerSuggestions.length) return;
        dispatch({ type: "OPEN_FILLER_REVIEW" });
        seekToMediaTime(allFillerSuggestions[0]!.start);
    };

    const advanceReview = useCallback((nextList: FillerSuggestion[], nextIndex: number) => {
        if (!nextList.length) {
            dispatch({ type: "ADVANCE_REVIEW", nextReviewIdx: 0, hasRemaining: false });
            return;
        }
        const clamped = ((nextIndex % nextList.length) + nextList.length) % nextList.length;
        dispatch({ type: "ADVANCE_REVIEW", nextReviewIdx: clamped, hasRemaining: true });
        seekToMediaTime(nextList[clamped]!.start);
    }, [seekToMediaTime]);

    const commitCleanupStep = useCallback((segmentId: string, nextSubs: SubtitleSegment[] | null, skipId?: boolean) => {
        const { draft: latestDraft, onChange: commit, pendingSuggestions: pending, clampedReviewIdx: curIdx } = latestRef.current;
        const remaining = pending.filter((item) => item.segmentId !== segmentId);
        const rawIdx = Math.min(curIdx, Math.max(0, remaining.length - 1));
        const hasRemaining = remaining.length > 0;
        const nextReviewIdx = hasRemaining ? ((rawIdx % remaining.length) + remaining.length) % remaining.length : 0;
        dispatch({
            type: "COMMIT_CLEANUP_STEP",
            segmentId,
            prevSubs: latestDraft.subtitles || [],
            nextSubs,
            curIdx,
            skipId,
            nextReviewIdx,
            hasRemaining,
        });
        if (nextSubs) commit({ ...latestDraft, subtitles: nextSubs });
        if (hasRemaining) seekToMediaTime(remaining[nextReviewIdx]!.start);
    }, [seekToMediaTime]);

    const handlePrevReview = useCallback(() => {
        advanceReview(latestRef.current.pendingSuggestions, latestRef.current.clampedReviewIdx - 1);
    }, [advanceReview]);

    const handleNextReview = useCallback(() => {
        advanceReview(latestRef.current.pendingSuggestions, latestRef.current.clampedReviewIdx + 1);
    }, [advanceReview]);

    const handleDoneReview = useCallback(() => dispatch({ type: "DONE_REVIEW" }), []);
    const handleChangeCleanupEdit = useCallback(
        (edit: { segmentId: string; text: string } | null) => dispatch({ type: "SET_CLEANUP_EDIT", edit }),
        []
    );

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
        const edit = latestRef.current.state.cleanupEdit;
        if (!edit || edit.segmentId !== s.segmentId) return;
        const trimmed = edit.text.trim();
        const allSubs = latestRef.current.draft.subtitles || [];
        const nextSubs = trimmed
            ? allSubs.map((seg) => (seg.id === s.segmentId ? { ...seg, text: trimmed } : seg))
            : allSubs.filter((seg) => seg.id !== s.segmentId);
        commitCleanupStep(s.segmentId, nextSubs, true);
    }, [commitCleanupStep]);

    const handleRemoveAllFillers = useCallback(() => {
        const { draft: latestDraft, onChange: commit, pendingSuggestions: pending, clampedReviewIdx: curIdx } = latestRef.current;
        const allSubs = latestDraft.subtitles || [];
        const byId = new Map(pending.map((s) => [s.segmentId, s.afterText]));
        const nextSubs = allSubs
            .map((seg) => (byId.has(seg.id) ? { ...seg, text: byId.get(seg.id)! } : seg))
            .filter((seg) => seg.text.trim().length > 0);
        dispatch({ type: "REMOVE_ALL_FILLERS", prevSubs: allSubs, nextSubs, curIdx });
        commit({ ...latestDraft, subtitles: nextSubs });
    }, []);

    const handleFontSizeChange = useCallback((v: number) => {
        const { draft: latestDraft, onChange: commit } = latestRef.current;
        if (v !== resolveSubtitleFontSize(latestDraft)) commit({ ...latestDraft, subtitleFontSize: v });
    }, []);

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
                            onClick={() => dispatch({ type: "TOGGLE_PANEL", panel: "style" })}
                            className="tpe-mode-btn tpe-nested-action"
                            data-active={effectiveSubPanel === 'style'}
                            title="Caption on/off, placement, font, backdrop, size, speaker color & transcript export"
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
                        {allFillerSuggestions.length > 0 && (
                            <button
                                type="button"
                                aria-expanded={isReviewingFillers}
                                onClick={() => (isReviewingFillers ? dispatch({ type: "SET_PANEL", panel: null }) : openFillerReview())}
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
                                            dispatch({ type: "SET_COPIED", copied: true });
                                            if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                                            copyTimerRef.current = setTimeout(() => dispatch({ type: "SET_COPIED", copied: false }), 1200);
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
