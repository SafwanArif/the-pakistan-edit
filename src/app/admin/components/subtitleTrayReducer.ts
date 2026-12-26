import type { SubtitleSegment } from "@/types/news";
import type { SubtitleDeletedNotice } from "./SubtitleRowList";

export type SubtitleSubPanel = 'style' | 'lines' | 'cleanup' | null;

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
    importError: string | null;
    importNotice: string | null;
}

export type SubtitleTrayAction =
    | { type: "SYNC_SESSION"; nextSessionKey: string; subtitles: SubtitleSegment[] | undefined }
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
    | { type: "SET_COPIED"; copied: boolean }
    | { type: "SET_IMPORT_STATUS"; error: string | null; notice: string | null }
    | { type: "IMPORT_SUBTITLES"; subtitles: SubtitleSegment[]; notice: string };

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
        const entry = rowSplitHistory[k];
        if (entry && (liveIds.has(k) || k === deletedNotice?.segment.id)) pruned[k] = entry;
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
    importError: null,
    importNotice: null,
});

export function subtitleTrayReducer(state: SubtitleTrayState, action: SubtitleTrayAction): SubtitleTrayState {
    switch (action.type) {
        case "SYNC_SESSION": {
            if (state.sessionKey !== action.nextSessionKey) {
                const trackTargetKey = (k: string) => {
                    const parts = k.split("::");
                    return parts.length >= 4 ? `${parts[0]}::${parts[1]}::${parts[3]}` : (parts[0] ?? "");
                };
                const isDifferentTrackOrMedia = trackTargetKey(state.sessionKey) !== trackTargetKey(action.nextSessionKey);
                return {
                    ...state,
                    sessionKey: action.nextSessionKey,
                    trackedCleanupSubs: action.subtitles,
                    undoStack: !isDifferentTrackOrMedia && state.trackedCleanupSubs?.length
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
                    importError: null,
                    importNotice: null,
                };
            }
            if (action.subtitles !== state.trackedCleanupSubs) {
                return {
                    ...state,
                    trackedCleanupSubs: action.subtitles,
                    undoStack: state.undoStack.length > 0 ? [] : state.undoStack,
                    rowSplitHistory: pruneRowHistory(state.rowSplitHistory, action.subtitles, state.deletedNotice),
                    importError: null,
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
        case "SET_IMPORT_STATUS":
            return { ...state, importError: action.error, importNotice: action.notice };
        case "IMPORT_SUBTITLES":
            return {
                ...state,
                trackedCleanupSubs: action.subtitles,
                activeSubPanel: 'lines',
                undoStack: [],
                rowSplitHistory: {},
                deletedNotice: null,
                skippedIds: [],
                reviewIdx: 0,
                cleanupEdit: null,
                focusRowId: null,
                searchOpen: false,
                searchQuery: "",
                searchMatchIdx: 0,
                importError: null,
                importNotice: action.notice,
            };
    }
}
