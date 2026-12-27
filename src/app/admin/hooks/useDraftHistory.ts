"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface DraftHistoryState<T> {
    snapshots: T[];
    index: number;
}

export interface UseDraftHistoryOptions<T> {
    initialDraft: T;
    limit?: number;
    debounceMs?: number;
    prepareSnapshot?: (draft: T) => T;
    areEqual?: (a: T, b: T) => boolean;
    onSnapshotsChange?: (snapshots: T[]) => void;
}

const pushEntry = <T,>(
    state: DraftHistoryState<T>,
    draft: T,
    limit: number,
    prepare?: (d: T) => T,
    areEqual?: (a: T, b: T) => boolean
): DraftHistoryState<T> => {
    const nextSnap = prepare ? prepare(draft) : draft;
    const base = state.snapshots.slice(0, state.index + 1);
    const tail = base[base.length - 1];
    if (tail !== undefined && (tail === nextSnap || (areEqual ? areEqual(tail, nextSnap) : false))) {
        return state;
    }
    const snapshots = [...base, nextSnap].slice(-limit);
    return { snapshots, index: snapshots.length - 1 };
};

/**
 * Studio-agnostic bounded linear undo/redo history hook with debounced commits.
 * Keeps zero imports from `@/types/carousel` or `@/types/news` to preserve bundle isolation.
 */
export function useDraftHistory<T>({
    initialDraft,
    limit = 25,
    debounceMs = 600,
    prepareSnapshot,
    areEqual,
    onSnapshotsChange,
}: UseDraftHistoryOptions<T>) {
    const [historyState, setHistoryState] = useState<DraftHistoryState<T>>(() => ({
        snapshots: [prepareSnapshot ? prepareSnapshot(initialDraft) : initialDraft],
        index: 0,
    }));
    const [hasPendingEdit, setHasPendingEdit] = useState(false);

    const historyRef = useRef<DraftHistoryState<T>>(historyState);
    const snapshotsRef = useRef<T[]>(historyState.snapshots);
    const hasPendingRef = useRef(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const latestDraftRef = useRef<T>(initialDraft);

    const optsRef = useRef({ limit, debounceMs, prepareSnapshot, areEqual, onSnapshotsChange });
    useEffect(() => {
        optsRef.current = { limit, debounceMs, prepareSnapshot, areEqual, onSnapshotsChange };
    }, [limit, debounceMs, prepareSnapshot, areEqual, onSnapshotsChange]);

    const clearTimer = useCallback(() => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
    }, []);

    const applyState = useCallback((next: DraftHistoryState<T>) => {
        hasPendingRef.current = false;
        historyRef.current = next;
        snapshotsRef.current = next.snapshots;
        setHasPendingEdit(false);
        setHistoryState(next);
    }, []);

    const resetHistory = useCallback((draft: T) => {
        clearTimer();
        latestDraftRef.current = draft;
        const snap = optsRef.current.prepareSnapshot ? optsRef.current.prepareSnapshot(draft) : draft;
        const next: DraftHistoryState<T> = { snapshots: [snap], index: 0 };
        applyState(next);
        optsRef.current.onSnapshotsChange?.(next.snapshots);
    }, [applyState, clearTimer]);

    const flushSnapshot = useCallback((draft: T) => {
        clearTimer();
        latestDraftRef.current = draft;
        const { limit: lim, prepareSnapshot: prep, areEqual: eq, onSnapshotsChange: onChange } = optsRef.current;
        const next = pushEntry(historyRef.current, draft, lim, prep, eq);
        applyState(next);
        onChange?.(next.snapshots);
        return next;
    }, [applyState, clearTimer]);

    const scheduleSnapshot = useCallback((draft: T, options?: { immediate?: boolean }) => {
        latestDraftRef.current = draft;
        if (options?.immediate) {
            flushSnapshot(draft);
            return;
        }
        clearTimer();
        if (!hasPendingRef.current) {
            hasPendingRef.current = true;
            setHasPendingEdit(true);
        }
        timerRef.current = setTimeout(() => {
            timerRef.current = null;
            flushSnapshot(latestDraftRef.current);
        }, optsRef.current.debounceMs);
    }, [clearTimer, flushSnapshot]);

    const patchSnapshots = useCallback((mapper: (snapshot: T) => T): boolean => {
        let changed = false;
        const nextSnapshots = historyRef.current.snapshots.map((snap) => {
            const nextSnap = mapper(snap);
            if (nextSnap === snap) return snap;
            changed = true;
            return nextSnap;
        });
        if (!changed) return false;
        const next: DraftHistoryState<T> = { ...historyRef.current, snapshots: nextSnapshots };
        historyRef.current = next;
        snapshotsRef.current = nextSnapshots;
        setHistoryState(next);
        return true;
    }, []);

    const stepHistory = useCallback((delta: -1 | 1, currentDraft: T): T | undefined => {
        let base = historyRef.current;
        if (delta === -1 && (timerRef.current !== null || hasPendingRef.current)) {
            clearTimer();
            const { limit: lim, prepareSnapshot: prep, areEqual: eq, onSnapshotsChange: onChange } = optsRef.current;
            base = pushEntry(base, currentDraft, lim, prep, eq);
            applyState(base);
            onChange?.(base.snapshots);
        } else if (delta === 1 && hasPendingRef.current) {
            return undefined;
        }
        const nextIdx = base.index + delta;
        if (nextIdx < 0 || nextIdx >= base.snapshots.length) {
            if (hasPendingRef.current) {
                hasPendingRef.current = false;
                setHasPendingEdit(false);
            }
            return undefined;
        }
        const target = base.snapshots[nextIdx];
        if (target === undefined) return undefined;
        clearTimer();
        latestDraftRef.current = target;
        applyState({ snapshots: base.snapshots, index: nextIdx });
        optsRef.current.onSnapshotsChange?.(base.snapshots);
        return target;
    }, [applyState, clearTimer]);

    useEffect(() => clearTimer, [clearTimer]);

    return {
        historyState,
        snapshotsRef,
        hasPendingEdit,
        clearTimer,
        resetHistory,
        flushSnapshot,
        scheduleSnapshot,
        patchSnapshots,
        stepHistory,
        canUndo: historyState.index > 0 || (hasPendingEdit && historyState.index >= 0),
        canRedo: !hasPendingEdit && historyState.index < historyState.snapshots.length - 1,
    };
}
