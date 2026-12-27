import type { VideoDraft } from "@/types/news";
import { toPersistableDraft } from "./videoIngestHelpers";

export const VIDEO_HISTORY_LIMIT = 25;

export interface VideoHistoryState {
    snapshots: VideoDraft[];
    index: number;
}

const snapshotsEqual = (a: VideoDraft, b: VideoDraft): boolean => {
    if (a === b) return true;
    try {
        return JSON.stringify(a) === JSON.stringify(b);
    } catch {
        return false;
    }
};

/** Strips bulky transient index arrays before recording a Video undo/redo snapshot. */
export const toVideoHistorySnapshot = (draft: VideoDraft): VideoDraft => toPersistableDraft(draft);

/** Creates a fresh single-entry linear Video undo/redo stack. */
export const createInitialVideoHistory = (draft: VideoDraft): VideoHistoryState => ({
    snapshots: [toVideoHistorySnapshot(draft)],
    index: 0,
});

/** Pushes a new linear snapshot, truncating any redo tail, deduping no-ops, and capping to `VIDEO_HISTORY_LIMIT`. */
export const pushVideoHistoryEntry = (
    state: VideoHistoryState,
    draft: VideoDraft
): VideoHistoryState => {
    const nextSnap = toVideoHistorySnapshot(draft);
    const current = state.snapshots[state.index];
    if (current && snapshotsEqual(current, nextSnap)) return state;

    const head = state.snapshots.slice(0, state.index + 1);
    head.push(nextSnap);
    if (head.length > VIDEO_HISTORY_LIMIT) {
        head.splice(0, head.length - VIDEO_HISTORY_LIMIT);
    }
    return { snapshots: head, index: head.length - 1 };
};
