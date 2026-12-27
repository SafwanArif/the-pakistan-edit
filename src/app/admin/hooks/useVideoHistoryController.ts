"use client";

import { useCallback, useRef, useState, type RefObject } from "react";
import { createDefaultVideoDraft, type VideoDraft } from "@/types/news";
import {
    createInitialVideoHistory,
    pushVideoHistoryEntry,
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

/** Manages bounded linear Video Studio undo/redo snapshots and debounced commits. */
export function useVideoHistoryController({
    videoDraftRef,
    trackDraftMediaUrls,
    pruneUnreferencedSessionMedia,
    commitDraft,
    mergeTransient,
}: UseVideoHistoryControllerOptions) {
    const [historyState, setHistoryState] = useState<VideoHistoryState>(() => createInitialVideoHistory(createDefaultVideoDraft()));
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
        setHistoryImmediate(createInitialVideoHistory(draft));
        pruneUnreferencedSessionMedia(undefined, draft, Boolean(options?.preserveServerCache));
    };

    const flushHistorySnapshot = (draft: VideoDraft) => {
        clearHistoryTimer();
        trackDraftMediaUrls(draft);
        setHistoryImmediate(pushVideoHistoryEntry(historyRef.current, draft));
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
        const nextSnapshots = historyRef.current.snapshots.map((snap) => {
            const nextSnap = mapper(snap);
            if (nextSnap === snap) return snap;
            changed = true;
            return nextSnap;
        });
        if (!changed) return;
        const next: VideoHistoryState = { ...historyRef.current, snapshots: nextSnapshots };
        historyRef.current = next;
        setHistoryState(next);
        if (prune) pruneUnreferencedSessionMedia();
    };

    const applyHistoryIndex = (base: VideoHistoryState, nextIdx: number) => {
        const snap = base.snapshots[nextIdx];
        if (!snap) return;
        setHistoryImmediate({ snapshots: base.snapshots, index: nextIdx });
        void commitDraft(mergeTransient(snap, videoDraftRef.current));
    };

    const undo = () => {
        const base = flushPendingHistory();
        if (base.index <= 0) return;
        applyHistoryIndex(base, base.index - 1);
    };

    const redo = () => {
        if (hasPendingHistoryRef.current) return;
        const base = historyRef.current;
        if (base.index >= base.snapshots.length - 1) return;
        clearHistoryTimer();
        applyHistoryIndex(base, base.index + 1);
    };

    return {
        historyState,
        historyRef,
        hasPendingHistoryEdit,
        clearHistoryTimer,
        resetHistory,
        flushHistorySnapshot,
        scheduleHistorySnapshot,
        patchHistorySnapshots,
        undo,
        redo,
        canUndo: historyState.index > 0 || (hasPendingHistoryEdit && historyState.index >= 0),
        canRedo: !hasPendingHistoryEdit && historyState.index < historyState.snapshots.length - 1,
    };
}
