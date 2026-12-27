"use client";

import { useCallback, useRef, useState, type RefObject } from "react";
import { createDefaultVideoDraft, type VideoDraft } from "@/types/news";
import {
    createInitialVideoHistory,
    pushVideoHistoryEntry,
    revertSingleHistoryEdit,
    type VideoHistoryState,
} from "../utils/videoHistory";

const VIDEO_HISTORY_DEBOUNCE_MS = 600;

interface UseVideoHistoryControllerOptions {
    videoDraftRef: RefObject<VideoDraft>;
    trackDraftMediaUrls: (draft: VideoDraft | undefined) => void;
    pruneUnreferencedSessionMedia: (extraRetained?: string[], liveDraftOverride?: VideoDraft, preserveServerCache?: boolean) => void;
    commitDraft: (nextDraft: VideoDraft, immediate?: boolean) => Promise<void>;
    mergeTransient: (restored: VideoDraft, current: VideoDraft) => VideoDraft;
}

/** Manages bounded Video Studio undo/redo history, debounced snapshot commits, selective revert, and history patching. */
export function useVideoHistoryController({
    videoDraftRef,
    trackDraftMediaUrls,
    pruneUnreferencedSessionMedia,
    commitDraft,
    mergeTransient,
}: UseVideoHistoryControllerOptions) {
    const [historyState, setHistoryState] = useState<VideoHistoryState>(() => createInitialVideoHistory(createDefaultVideoDraft(), 0));
    const [hasPendingHistoryEdit, setHasPendingHistoryEdit] = useState(false);
    const historyRef = useRef<VideoHistoryState>(historyState);
    const hasPendingHistoryRef = useRef(false);
    const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearHistoryTimer = useCallback(() => {
        if (historyTimerRef.current !== null) {
            clearTimeout(historyTimerRef.current);
            historyTimerRef.current = null;
        }
    }, []);

    const setHistoryImmediate = (next: VideoHistoryState) => {
        hasPendingHistoryRef.current = false;
        historyRef.current = next;
        setHasPendingHistoryEdit(false);
        setHistoryState(next);
    };

    const resetHistory = (draft: VideoDraft, options?: { preserveServerCache?: boolean }) => {
        clearHistoryTimer();
        trackDraftMediaUrls(draft);
        setHistoryImmediate(createInitialVideoHistory(draft, 0));
        pruneUnreferencedSessionMedia(undefined, draft, Boolean(options?.preserveServerCache));
    };

    const flushHistorySnapshot = (draft: VideoDraft, label?: string) => {
        clearHistoryTimer();
        trackDraftMediaUrls(draft);
        setHistoryImmediate(pushVideoHistoryEntry(historyRef.current, draft, { label }));
        pruneUnreferencedSessionMedia();
    };

    const flushPendingHistory = (): VideoHistoryState => {
        clearHistoryTimer();
        if (!hasPendingHistoryRef.current) return historyRef.current;
        const next = pushVideoHistoryEntry(historyRef.current, videoDraftRef.current);
        setHistoryImmediate(next);
        pruneUnreferencedSessionMedia();
        return next;
    };

    const scheduleHistorySnapshot = () => {
        clearHistoryTimer();
        if (!hasPendingHistoryRef.current) {
            hasPendingHistoryRef.current = true;
            setHasPendingHistoryEdit(true);
        }
        historyTimerRef.current = setTimeout(() => {
            historyTimerRef.current = null;
            flushHistorySnapshot(videoDraftRef.current);
        }, VIDEO_HISTORY_DEBOUNCE_MS);
    };

    const patchHistorySnapshots = (mapper: (snapshot: VideoDraft) => VideoDraft, prune = false) => {
        let changed = false;
        const nextEntries = historyRef.current.entries.map((entry) => {
            const nextSnap = mapper(entry.snapshot);
            if (nextSnap === entry.snapshot) return entry;
            changed = true;
            return { ...entry, snapshot: nextSnap };
        });
        if (!changed) return;
        const next: VideoHistoryState = { ...historyRef.current, entries: nextEntries };
        historyRef.current = next;
        setHistoryState(next);
        if (prune) pruneUnreferencedSessionMedia();
    };

    const applyHistoryIndex = (base: VideoHistoryState, nextIdx: number) => {
        const entry = base.entries[nextIdx];
        if (!entry) return;
        setHistoryImmediate({ entries: base.entries, index: nextIdx });
        void commitDraft(mergeTransient(entry.snapshot, videoDraftRef.current));
    };

    const undo = () => {
        const base = flushPendingHistory();
        if (base.index <= 0) return;
        applyHistoryIndex(base, base.index - 1);
    };

    const redo = () => {
        if (hasPendingHistoryRef.current) return;
        const base = historyRef.current;
        if (base.index >= base.entries.length - 1) return;
        clearHistoryTimer();
        applyHistoryIndex(base, base.index + 1);
    };

    const jumpToHistoryIndex = (targetIndex: number) => {
        const base = flushPendingHistory();
        const nextIdx = Math.max(0, Math.min(base.entries.length - 1, Math.trunc(targetIndex)));
        if (nextIdx === base.index) return;
        applyHistoryIndex(base, nextIdx);
    };

    const revertHistoryItem = (targetIndex: number) => {
        const base = flushPendingHistory();
        if (targetIndex <= 0 || targetIndex > base.index) return;
        const prevEntry = base.entries[targetIndex - 1];
        const targetEntry = base.entries[targetIndex];
        if (!prevEntry || !targetEntry) return;
        const reverted = mergeTransient(
            revertSingleHistoryEdit(videoDraftRef.current, prevEntry.snapshot, targetEntry.snapshot),
            videoDraftRef.current
        );
        void commitDraft(reverted);
        flushHistorySnapshot(reverted, `Reverted: ${targetEntry.label}`);
    };

    return {
        historyState,
        historyRef,
        hasPendingHistoryEdit,
        clearHistoryTimer,
        resetHistory,
        flushHistorySnapshot,
        flushPendingHistory,
        scheduleHistorySnapshot,
        patchHistorySnapshots,
        undo,
        redo,
        jumpToHistoryIndex,
        revertHistoryItem,
        canUndo: historyState.index > 0 || (hasPendingHistoryEdit && historyState.index >= 0),
        canRedo: !hasPendingHistoryEdit && historyState.index < historyState.entries.length - 1,
    };
}
