"use client";

import React, { useEffect, useReducer, useRef, useState } from "react";
import {
    type SecondarySubtitleTrack, type SubtitleBackdropId, type SubtitleColorId, type SubtitleFontId,
    type SubtitleGrowDirection, type SubtitlePosition, type SubtitleSegment, type SubtitleTrackId, type SubtitleTranslationStyle, type VideoAspectRatio, type VideoDraft,
    SUBTITLE_BACKDROP_OPTIONS, SUBTITLE_COLOR_OPTIONS, SUBTITLE_FONT_OPTIONS, SUBTITLE_TRANSLATION_GAP_BOUNDS, TRANSCRIBE_LANGUAGE_OPTIONS, addSecondaryTrackForScope, applyUrduDefaultsIfTransitioned, clamp,
    createAdjacentSubtitle, createSecondarySubtitleTrackFromPrimary, downloadSourceSrtFile, downloadSrtFile,
    getActiveSceneAtTime, getDefaultSubtitleGrow, getMediaSubtitleTimelineTime, getPrimarySubtitleTrack, getSceneRoleLabel, getSecondarySubtitleTrack, getSubtitleOffsetBounds,
    getSubtitleOffsetY, hasSecondaryTrackForScope, hasTranslationsInSubtitles, hasUrduScriptInSubtitles, isCustomVideoScene, isUrduFontId, joinConsecutiveCues, mergeDualSpeakerCues, parseSrtContent, removeSecondaryTrackForScope, resolveSceneSubtitleOwner, resolveSubtitleFontSize,
    round2, scanSubtitleFillers, splitCueToDualSpeaker, swapSubtitleTrackPositions, type FillerSuggestion, type TranscribeLanguageMode,
} from "@/types/news";
import { generateShortId } from "@/utils/idUtils";
import { EyeIcon, EyeOffIcon, SearchIcon, TrashIcon } from "@/components/icons/TPEIcons";
import { stopEventPropagation } from "../utils/domUtils";
import { hidePopover, useNativePopover } from "./EditorialTools";
import { ScrubPillSlider } from "./ScrubPillSlider";
import type { WhisperTranscribeController } from "../hooks/useWhisperTranscribe";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";
import { SubtitleRowList } from "./SubtitleRowList";
import { SubtitleCleanupCard } from "./SubtitleCleanupCard";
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

const POSITION_OPTIONS = [['bottom', 'LOW'], ['middle', 'MID'], ['high', 'HIGH']] as const;
const SUBTITLE_FONT_ENTRIES = Object.entries(SUBTITLE_FONT_OPTIONS) as [SubtitleFontId, { label: string }][];
const SUBTITLE_BACKDROP_ENTRIES = Object.entries(SUBTITLE_BACKDROP_OPTIONS) as [SubtitleBackdropId, { label: string }][];
const SUBTITLE_COLOR_ENTRIES = Object.entries(SUBTITLE_COLOR_OPTIONS) as [SubtitleColorId, { label: string; cssColor: string }][];
const EMPTY_SUBTITLES: SubtitleSegment[] = [];

const applyTrackLanguageStyle = (
    targetDraft: VideoDraft,
    track: SubtitleTrackId,
    mode: TranscribeLanguageMode
): VideoDraft => {
    if (track === "secondary") {
        const sec = targetDraft.secondarySubtitles;
        if (!sec) return targetDraft;
        if (mode === "en") {
            if (!isUrduFontId(sec.font)) return targetDraft;
            return { ...targetDraft, secondarySubtitles: { ...sec, font: "plus-jakarta", color: "white", bold: false } };
        }
        const nextFont = isUrduFontId(sec.font) ? sec.font : "noto-nastaliq";
        if (sec.font === nextFont && sec.color === "green" && sec.bold === true) return targetDraft;
        return { ...targetDraft, secondarySubtitles: { ...sec, font: nextFont, color: "green", bold: true } };
    }
    if (mode === "en") {
        if (!isUrduFontId(targetDraft.subtitleFont)) return targetDraft;
        return { ...targetDraft, subtitleFont: "plus-jakarta", subtitleColor: "white", subtitleBold: false };
    }
    const nextFont = isUrduFontId(targetDraft.subtitleFont) ? targetDraft.subtitleFont : "noto-nastaliq";
    if (targetDraft.subtitleFont === nextFont && targetDraft.subtitleColor === "green" && targetDraft.subtitleBold === true) {
        return targetDraft;
    }
    return { ...targetDraft, subtitleFont: nextFont, subtitleColor: "green", subtitleBold: true };
};

type TrackStylePatch = {
    enabled?: boolean;
    position?: SubtitlePosition;
    offsetYByRatio?: Partial<Record<VideoAspectRatio, number>> | undefined;
    fontSize?: number;
    font?: SubtitleFontId;
    backdrop?: SubtitleBackdropId;
    color?: SubtitleColorId;
    bold?: boolean;
    grow?: SubtitleGrowDirection;
    speakerColor?: boolean;
    ignoreSafeZone?: boolean;
    translation?: SubtitleTranslationStyle;
};

interface SubtitleEditorTrayProps {
    draft: VideoDraft;
    activeDisplayTime?: number;
    onChange: (d: VideoDraft) => void;
    seekTo: (time: number) => void;
    transcribe: WhisperTranscribeController;
}

/** Inline speech-to-text subtitle generator and live per-line editor (supports dual CC 1 & CC 2 tracks and custom angle clips). */
export const SubtitleEditorTray: React.FC<SubtitleEditorTrayProps> = ({
    draft, activeDisplayTime, onChange, seekTo, transcribe,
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
    const langCluster = (
        <div role="group" aria-label="Transcription language" className="tpe-mode-cluster tpe-sub-cluster">
            {TRANSCRIBE_LANGUAGE_OPTIONS.map((opt) => {
                const active = activeLang === opt.id;
                return (
                    <button
                        key={opt.id}
                        type="button"
                        aria-pressed={active}
                        disabled={transcribe.isTranscribing}
                        onClick={() => setActiveLang(opt.id)}
                        className="tpe-mode-btn tpe-sub-cc-btn"
                        data-active={active}
                        title={opt.title}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );

    const scopeMediaUrl = activeCustomScene ? (activeCustomScene.mediaUrl ?? "") : draft.videoUrl;
    const scopeLabel = activeCustomEntry
        ? `${String(activeCustomEntry.idx + 1).padStart(2, "0")}. ${getSceneRoleLabel(scenes, activeCustomEntry.idx)}`
        : "MASTER";
    const nextSessionKey = `${activeCustomScene ? activeCustomScene.id : "master"}::${scopeMediaUrl}::${transcribe.generation}::${activeTrack}`;
    const [state, dispatch] = useReducer(
        subtitleTrayReducer,
        { sessionKey: nextSessionKey, subtitles },
        ({ sessionKey, subtitles: initialSubs }) => createInitialSubtitleTrayState(sessionKey, initialSubs)
    );
    if (state.sessionKey !== nextSessionKey || state.trackedCleanupSubs !== subtitles) {
        dispatch({ type: "SYNC_SESSION", nextSessionKey, videoUrl: scopeMediaUrl, subtitles });
    }
    const {
        activeSubPanel, reviewIdx, skippedIds, undoStack, rowSplitHistory,
        deletedNotice, cleanupEdit, focusRowId, searchOpen, searchQuery,
        searchMatchIdx, searchScrollNonce, copiedTranscript, importError, importNotice,
    } = state;
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const srtInputRef = useRef<HTMLInputElement | null>(null);
    const srtPop = useNativePopover();
    const srtMenuRef = useRef<HTMLDivElement>(null);
    useEffect(() => () => { if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current); }, []);
    const copyTextToClipboard = (text: string) => {
        try {
            void navigator.clipboard?.writeText(text)
                ?.then(() => {
                    dispatch({ type: "SET_COPIED", copied: true });
                    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
                    copyTimerRef.current = setTimeout(() => dispatch({ type: "SET_COPIED", copied: false }), 1200);
                })
                ?.catch(() => {});
        } catch { /* clipboard unavailable on insecure LAN origins */ }
        hidePopover(srtMenuRef.current);
    };

    const patchActiveSubtitles = (nextSubs: SubtitleSegment[], enableTrack = false, preferredLang?: TranscribeLanguageMode) => {
        const finalizeTrackDraft = (nextDraft: VideoDraft): VideoDraft => {
            const withLang = preferredLang && !(preferredLang === "en" && hasUrduScriptInSubtitles(nextSubs))
                ? applyTrackLanguageStyle(nextDraft, activeTrack, preferredLang)
                : nextDraft;
            return applyUrduDefaultsIfTransitioned(withLang, activeTrack, subtitles, nextSubs);
        };
        if (activeCustomEntry) {
            const targetIdx = activeCustomEntry.idx;
            const targetScene = scenes[targetIdx];
            if (!targetScene) return;
            const nextScene = { ...targetScene };
            if (enableTrack && nextScene.showSubtitles === false) delete nextScene.showSubtitles;
            if (activeTrack === "secondary") nextScene.secondarySubtitles = nextSubs;
            else nextScene.subtitles = nextSubs.length ? nextSubs : undefined;
            const nextScenes = [...scenes];
            nextScenes[targetIdx] = nextScene;
            const baseSec = draft.secondarySubtitles ?? { ...createSecondarySubtitleTrackFromPrimary(draft), hideOnMaster: true };
            const nextDraft: VideoDraft = {
                ...draft,
                scenes: nextScenes,
                ...(activeTrack === "secondary"
                    ? { secondarySubtitles: enableTrack ? { ...baseSec, enabled: true } : baseSec }
                    : (enableTrack ? { showSubtitles: true } : {})),
            };
            onChange(finalizeTrackDraft(nextDraft));
            return;
        }
        if (activeTrack === "secondary") {
            const baseSec = draft.secondarySubtitles ?? createSecondarySubtitleTrackFromPrimary(draft);
            const { hideOnMaster: _omitHide, ...cleanSec } = baseSec;
            void _omitHide;
            const nextDraft: VideoDraft = {
                ...draft,
                secondarySubtitles: {
                    ...cleanSec,
                    subtitles: nextSubs,
                    ...(enableTrack ? { enabled: true } : {}),
                },
            };
            onChange(finalizeTrackDraft(nextDraft));
        } else {
            const nextDraft: VideoDraft = {
                ...draft,
                subtitles: nextSubs,
                ...(enableTrack ? { showSubtitles: true } : {}),
            };
            onChange(finalizeTrackDraft(nextDraft));
        }
    };

    const patchActiveStyle = (patch: TrackStylePatch) => {
        if (activeTrack === "secondary") {
            const baseSec = draft.secondarySubtitles ?? createSecondarySubtitleTrackFromPrimary(draft);
            const nextSec: SecondarySubtitleTrack = { ...baseSec };
            if (patch.enabled !== undefined) nextSec.enabled = patch.enabled;
            if (patch.position !== undefined) nextSec.position = patch.position;
            if ("offsetYByRatio" in patch) {
                if (patch.offsetYByRatio && Object.keys(patch.offsetYByRatio).length) nextSec.offsetYByRatio = patch.offsetYByRatio;
                else delete nextSec.offsetYByRatio;
            }
            if (patch.fontSize !== undefined) nextSec.fontSize = patch.fontSize;
            if (patch.font !== undefined) nextSec.font = patch.font;
            if (patch.backdrop !== undefined) nextSec.backdrop = patch.backdrop;
            if (patch.color !== undefined) nextSec.color = patch.color;
            if (patch.bold !== undefined) nextSec.bold = patch.bold;
            if (patch.grow !== undefined) nextSec.grow = patch.grow;
            if (patch.speakerColor !== undefined) nextSec.speakerColor = patch.speakerColor;
            if ("ignoreSafeZone" in patch) {
                if (patch.ignoreSafeZone) nextSec.ignoreSafeZone = true;
                else delete nextSec.ignoreSafeZone;
            }
            if ("translation" in patch) {
                if (patch.translation && Object.keys(patch.translation).length) nextSec.translation = patch.translation;
                else delete nextSec.translation;
            }
            onChange({ ...draft, secondarySubtitles: nextSec });
        } else {
            onChange({
                ...draft,
                ...(patch.enabled !== undefined ? { showSubtitles: patch.enabled } : {}),
                ...(patch.position !== undefined ? { subtitlePosition: patch.position } : {}),
                ...("offsetYByRatio" in patch ? { subtitleOffsetYByRatio: patch.offsetYByRatio } : {}),
                ...(patch.fontSize !== undefined ? { subtitleFontSize: patch.fontSize } : {}),
                ...(patch.font !== undefined ? { subtitleFont: patch.font } : {}),
                ...(patch.backdrop !== undefined ? { subtitleBackdrop: patch.backdrop } : {}),
                ...(patch.color !== undefined ? { subtitleColor: patch.color } : {}),
                ...(patch.bold !== undefined ? { subtitleBold: patch.bold } : {}),
                ...(patch.grow !== undefined ? { subtitleGrow: patch.grow } : {}),
                ...(patch.speakerColor !== undefined ? { subtitleSpeakerColor: patch.speakerColor } : {}),
                ...("ignoreSafeZone" in patch ? { subtitleIgnoreSafeZone: patch.ignoreSafeZone } : {}),
                ...("translation" in patch ? { subtitleTranslation: patch.translation } : {}),
            });
        }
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
        try {
            const raw = await file.text();
            const parsed = parseSrtContent(raw);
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
        } catch {
            dispatch({ type: "SET_IMPORT_STATUS", error: "Unable to read .SRT file.", notice: null });
        } finally {
            input.value = "";
        }
    };
    const alteredRowIds = new Set(Object.keys(rowSplitHistory));
    const showSubtitles = trackData.enabled;
    const speakerColorOn = trackData.speakerColor;
    const safeZoneOn = !trackData.ignoreSafeZone;

    const allFillerSuggestions = scanSubtitleFillers(subtitles);
    const pendingSuggestions = allFillerSuggestions.filter((s) => !skippedIds.includes(s.segmentId));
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
        patchActiveSubtitles(subtitles.map((s) => (s.id === id ? { ...s, text } : s)));
    };

    const handleUpdateTranslation = (id: string, translation: string) => {
        patchActiveSubtitles(subtitles.map((s) => {
            if (s.id !== id) return s;
            if (!translation) {
                const { translation: _omit, ...rest } = s;
                void _omit;
                return rest;
            }
            return { ...s, translation };
        }));
    };

    const handleUpdateTiming = (id: string, field: 'start' | 'end', nextSec: number) => {
        const rawClipDur = activeCustomScene ? activeCustomScene.mediaDuration : draft.videoDuration;
        const maxDur = rawClipDur && rawClipDur > 0 ? rawClipDur : undefined;
        let changed = false;
        const updated = subtitles.map((s) => {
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
        patchActiveSubtitles(updated.toSorted((a, b) => a.start - b.start));
    };

    const maxActiveDur = activeCustomScene ? activeCustomScene.mediaDuration : draft.videoDuration;
    const handleInsertAdjacent = (id: string, position: 'above' | 'below') => {
        const idx = subtitles.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const inserted = createAdjacentSubtitle(subtitles, idx, position, maxActiveDur);
        const insertAt = position === 'above' ? idx : idx + 1;
        dispatch({ type: "SET_FOCUS_ROW", rowId: inserted.id });
        const nextSubs = [...subtitles.slice(0, insertAt), inserted, ...subtitles.slice(insertAt)]
            .toSorted((a, b) => a.start - b.start);
        patchActiveSubtitles(nextSubs);
    };

    const handleSplitDual = (id: string) => {
        const idx = subtitles.findIndex((s) => s.id === id);
        if (idx < 0) return;
        const original = subtitles[idx]!;
        dispatch({ type: "RECORD_ROW_HISTORY", id, entries: [original], focusRowId: id });
        const split = splitCueToDualSpeaker(original);
        patchActiveSubtitles([...subtitles.slice(0, idx), split, ...subtitles.slice(idx + 1)]);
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
        patchActiveSubtitles(subtitles.map((s) => (s.id === id ? { ...s, speaker: s.speaker === 2 ? 1 : 2 } : s)));
    };

    const combineWithNext = (id: string, combine: (a: SubtitleSegment, b: SubtitleSegment) => SubtitleSegment) => {
        const idx = subtitles.findIndex((s) => s.id === id);
        if (idx < 0 || idx + 1 >= subtitles.length) return;
        const first = subtitles[idx]!;
        const second = subtitles[idx + 1]!;
        dispatch({ type: "RECORD_ROW_HISTORY", id, entries: [first, second] });
        patchActiveSubtitles([...subtitles.slice(0, idx), combine(first, second), ...subtitles.slice(idx + 2)]);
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
        if (!allFillerSuggestions.length) return;
        dispatch({ type: "OPEN_FILLER_REVIEW" });
        seekToMediaTime(allFillerSuggestions[0]!.start);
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

    const ccSize = resolveSubtitleFontSize({ aspectRatio: draft.aspectRatio, subtitleFontSize: trackData.fontSize });
    const handleFontSizeChange = (v: number) => {
        if (v !== ccSize) patchActiveStyle({ fontSize: v });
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
    const activeGrow = trackData.grow ?? getDefaultSubtitleGrow(ratio);
    const subOffsetBounds = getSubtitleOffsetBounds(ratio, trackData.position);
    const subOffsetY = getSubtitleOffsetY(trackData.offsetYByRatio, ratio, trackData.position);
    const setSubOffsetY = (nextOffset: number) => {
        const clamped = Math.round(clamp(nextOffset, subOffsetBounds.min, subOffsetBounds.max));
        const nextMap = { ...trackData.offsetYByRatio };
        if (clamped === 0) delete nextMap[ratio];
        else nextMap[ratio] = clamped;
        patchActiveStyle({ offsetYByRatio: Object.keys(nextMap).length ? nextMap : undefined });
    };
    const masterTotalCount = (draft.subtitles?.length ?? 0) + (draft.secondarySubtitles?.subtitles?.length ?? 0);

    return (
        <div className="tpe-flex-col tpe-sub-tray">
            <input
                ref={srtInputRef}
                type="file"
                accept=".srt,text/plain"
                tabIndex={-1}
                aria-hidden="true"
                style={{ display: "none" }}
                onChange={handleImportSrtFile}
            />
            {customVideoEntries.length > 0 && (
                <div className="tpe-flex-row tpe-sub-track-bar" role="tablist" aria-label="Clip subtitle source">
                    <div className="tpe-mode-cluster tpe-sub-cluster">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={!activeCustomScene}
                            onClick={() => setSelectedScope("master")}
                            className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                            data-active={!activeCustomScene}
                            title="Edit subtitles timed to the Master clip"
                        >
                            MASTER{masterTotalCount > 0 ? ` (${masterTotalCount})` : ""}
                        </button>
                        {customVideoEntries.map(({ scene, idx }) => {
                            const count = (scene.subtitles?.length ?? 0) + (scene.secondarySubtitles?.length ?? 0);
                            const label = `${String(idx + 1).padStart(2, "0")}. ${getSceneRoleLabel(scenes, idx)}${scene.hidden ? " (HIDDEN)" : ""}`;
                            const selected = activeCustomScene?.id === scene.id;
                            return (
                                <button
                                    key={scene.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={selected}
                                    onClick={() => setSelectedScope(scene.id)}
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
            <div className="tpe-flex-row tpe-sub-track-bar" role="tablist" aria-label="Subtitle tracks">
                {(() => {
                    const canClearActiveTrack = subtitles.length > 0;
                    const canDeleteCc2Track = activeTrack === "secondary" && hasSecondaryTrack && subtitles.length === 0;
                    const showRightTrackAction = canClearActiveTrack || canDeleteCc2Track;
                    const showLeftTrackSwap = hasSecondaryTrack;
                    return (
                        <>
                            {showLeftTrackSwap ? (
                                <button
                                    type="button"
                                    onClick={handleSwapCcPositions}
                                    className="tpe-mode-btn tpe-icon-btn tpe-sub-track-swap"
                                    aria-label="Swap CC 1 and CC 2 vertical positions"
                                    title="Swap CC 1 & CC 2 vertical positions (position, Y shift, and grow direction)"
                                >
                                    ⇅
                                </button>
                            ) : showRightTrackAction ? (
                                <span aria-hidden="true" className="tpe-sub-track-spacer" />
                            ) : null}
                            <div className="tpe-mode-cluster tpe-sub-cluster">
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={activeTrack === "primary"}
                                    onClick={() => setRequestedTrack("primary")}
                                    className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                                    data-active={activeTrack === "primary"}
                                    title={`Primary subtitle track (CC 1) for ${scopeLabel}`}
                                >
                                    CC 1{scopedPrimarySubs.length > 0 ? ` (${scopedPrimarySubs.length})` : ""}
                                </button>
                                {hasSecondaryTrack ? (
                                    <button
                                        type="button"
                                        role="tab"
                                        aria-selected={activeTrack === "secondary"}
                                        onClick={() => setRequestedTrack("secondary")}
                                        className="tpe-mode-btn tpe-sub-cc-btn tpe-tabular-nums"
                                        data-active={activeTrack === "secondary"}
                                        title={`Secondary subtitle track (CC 2) for ${scopeLabel}`}
                                    >
                                        CC 2{scopedSecondarySubs.length > 0 ? ` (${scopedSecondarySubs.length})` : ""}
                                    </button>
                                ) : (
                                    <button
                                        type="button"
                                        onClick={handleAddCc2}
                                        className="tpe-mode-btn tpe-sub-util-btn"
                                        title={`Add an independent second subtitle track (CC 2) for ${scopeLabel}`}
                                    >
                                        + CC 2
                                    </button>
                                )}
                            </div>
                            {canClearActiveTrack ? (
                                <button
                                    type="button"
                                    disabled={transcribe.isTranscribing}
                                    onClick={() => {
                                        dispatch({ type: "SET_PANEL", panel: null });
                                        patchActiveSubtitles([]);
                                    }}
                                    className="tpe-mode-btn tpe-icon-btn tpe-sub-track-remove"
                                    aria-label={`Clear all subtitles on ${activeTrack === "secondary" ? "CC 2" : "CC 1"} (${scopeLabel})`}
                                    title={`Clear all subtitles on ${activeTrack === "secondary" ? "CC 2" : "CC 1"}`}
                                >
                                    ×
                                </button>
                            ) : canDeleteCc2Track ? (
                                <button
                                    type="button"
                                    disabled={transcribe.isTranscribing}
                                    onClick={handleRemoveCc2}
                                    className="tpe-mode-btn tpe-icon-btn tpe-sub-track-remove tpe-sub-track-delete"
                                    aria-label={`Delete CC 2 subtitle track from ${scopeLabel}`}
                                    title={`Delete CC 2 subtitle track from ${scopeLabel}`}
                                >
                                    <TrashIcon width={10} height={10} />
                                </button>
                            ) : showLeftTrackSwap ? (
                                <span aria-hidden="true" className="tpe-sub-track-spacer" />
                            ) : null}
                        </>
                    );
                })()}
            </div>
            {/* Compact 1-Row Sub-Tab Bar matching MotionControlDeck */}
            {subtitles.length === 0 && (
                <div className="tpe-flex-row tpe-sub-track-bar">
                    {langCluster}
                    {canSkipCc1 && (
                        <button
                            type="button"
                            aria-pressed={skipCc1}
                            disabled={transcribe.isTranscribing}
                            onClick={() => setSkipCc1((v) => !v)}
                            className="tpe-mode-btn tpe-sub-cc-btn"
                            data-active={skipCc1}
                            title="Skip timestamps already covered by CC 1 so English cues are not re-transcribed"
                        >
                            SKIP CC 1
                        </button>
                    )}
                </div>
            )}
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
                    <div className="tpe-flex-row tpe-sub-band tpe-sub-placement-band">
                        <div role="group" aria-label="Subtitle vertical position" className="tpe-mode-cluster tpe-sub-cluster tpe-sub-pos-cluster" title="Vertical anchor placement">
                            {POSITION_OPTIONS.map(([pos, lbl]) => {
                                const active = trackData.position === pos;
                                return (
                                    <button
                                        key={pos}
                                        type="button"
                                        aria-pressed={active}
                                        onClick={() => {
                                            if (!active) {
                                                const nextMap = { ...trackData.offsetYByRatio };
                                                delete nextMap[ratio];
                                                patchActiveStyle({
                                                    position: pos,
                                                    offsetYByRatio: Object.keys(nextMap).length ? nextMap : undefined,
                                                });
                                            }
                                        }}
                                        className="tpe-mode-btn tpe-sub-pos-btn"
                                        data-active={active}
                                    >
                                        {lbl}
                                    </button>
                                );
                            })}
                        </div>
                        <span aria-hidden="true" className="tpe-sub-vdiv" />
                        <div className="tpe-flex-row tpe-sub-shift-group" role="group" aria-label={`Vertical caption offset for ${ratio}`}>
                            <button
                                type="button"
                                className="tpe-crop-trim-step tpe-sub-step-btn"
                                disabled={subOffsetY <= subOffsetBounds.min}
                                aria-label="Move captions down"
                                title="Move captions down 1px (Shift+Click: 10px)"
                                onClick={(e) => setSubOffsetY(subOffsetY - (e.shiftKey ? 10 : 1))}
                            >
                                ↓
                            </button>
                            <ScrubPillSlider
                                label="Y SHIFT"
                                value={subOffsetY}
                                min={subOffsetBounds.min}
                                max={subOffsetBounds.max}
                                step={1}
                                unit="px"
                                defaultValue={0}
                                width="114px"
                                height="24px"
                                title={`Vertical offset from ${trackData.position.toUpperCase()} anchor for ${ratio} (+ up / - down, Alt+Click resets to 0px)`}
                                onChange={setSubOffsetY}
                            />
                            <button
                                type="button"
                                className="tpe-crop-trim-step tpe-sub-step-btn"
                                disabled={subOffsetY >= subOffsetBounds.max}
                                aria-label="Move captions up"
                                title="Move captions up 1px (Shift+Click: 10px)"
                                onClick={(e) => setSubOffsetY(subOffsetY + (e.shiftKey ? 10 : 1))}
                            >
                                ↑
                            </button>
                            {subOffsetY !== 0 && (
                                <button
                                    type="button"
                                    className="tpe-sub-reset-btn"
                                    aria-label="Reset caption vertical shift to 0px"
                                    title="Reset caption vertical shift to 0px"
                                    onClick={() => setSubOffsetY(0)}
                                >
                                    ↺
                                </button>
                            )}
                        </div>
                    </div>

                    <div className="tpe-flex-row tpe-sub-band tpe-sub-type-band">
                        <select
                            aria-label="Caption font family"
                            title={scopedIsUrdu ? "Urdu track — English fonts disabled (switch between Noto Nastaliq Urdu & Noto Sans Arabic)" : "Caption font family"}
                            value={scopedIsUrdu ? (isUrduFontId(trackData.font) ? trackData.font : "noto-nastaliq") : trackData.font}
                            onChange={(e) => patchActiveStyle({ font: e.target.value as SubtitleFontId })}
                            className="tpe-select tpe-sub-select"
                        >
                            {SUBTITLE_FONT_ENTRIES.map(([id, opt]) => {
                                const disabled = scopedIsUrdu && !isUrduFontId(id);
                                return (
                                    <option key={id} value={id} disabled={disabled} className="tpe-sub-select-opt">
                                        {opt.label}
                                    </option>
                                );
                            })}
                        </select>

                        <select
                            aria-label="Caption backdrop style"
                            title="Caption backdrop style"
                            value={trackData.backdrop}
                            onChange={(e) => patchActiveStyle({ backdrop: e.target.value as SubtitleBackdropId })}
                            className="tpe-select tpe-sub-select"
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
                            width="90px"
                            height="24px"
                            title="Drag or click to set caption font size (18–56px)"
                            onChange={handleFontSizeChange}
                        />
                    </div>

                    <div className="tpe-flex-row tpe-sub-band tpe-sub-controls-band">
                        <div className="tpe-flex-row tpe-sub-format-group">
                            <button
                                type="button"
                                aria-pressed={trackData.bold}
                                aria-label="Toggle bold captions"
                                onClick={() => patchActiveStyle({ bold: !trackData.bold })}
                                className="tpe-sub-bold-btn"
                                data-active={trackData.bold}
                                title={trackData.bold ? "Bold: ON (click for regular weight)" : "Bold: OFF (click for bold weight)"}
                            >
                                B
                            </button>

                            <div role="group" aria-label="Caption text colour" className="tpe-flex-row tpe-sub-swatches" title="Caption text colour (P. logo brand palette)">
                                {SUBTITLE_COLOR_ENTRIES.map(([colorId, opt]) => {
                                    const active = trackData.color === colorId;
                                    return (
                                        <button
                                            key={colorId}
                                            type="button"
                                            aria-pressed={active}
                                            aria-label={`${opt.label} captions`}
                                            onClick={() => { if (!active) patchActiveStyle({ color: colorId }); }}
                                            className="tpe-sub-swatch-btn"
                                            data-active={active}
                                            title={`${opt.label} caption text`}
                                        >
                                            <span aria-hidden="true" className="tpe-sub-swatch-dot" style={{ backgroundColor: opt.cssColor }} />
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        <span aria-hidden="true" className="tpe-sub-vdiv" />

                        <div className="tpe-flex-row tpe-sub-chip-group">
                            <button
                                type="button"
                                aria-pressed={safeZoneOn}
                                onClick={() => patchActiveStyle({ ignoreSafeZone: safeZoneOn ? true : undefined })}
                                className="tpe-sub-chip"
                                data-active={safeZoneOn}
                                title="Respect platform right-rail safe zone (turn OFF for truly centered full-width captions in preview & export)"
                            >
                                SAFE
                            </button>
                            <button
                                type="button"
                                aria-pressed={activeGrow === "up"}
                                onClick={() => patchActiveStyle({ grow: activeGrow === "up" ? "down" : "up" })}
                                className="tpe-sub-chip"
                                data-active={activeGrow === "up"}
                                title={activeGrow === "up"
                                    ? "Multi-line growth: UP (bottom line stays fixed, extra lines push upward)"
                                    : "Multi-line growth: DOWN (top line stays fixed, extra lines drop downward)"}
                            >
                                {activeGrow === "up" ? "↑ UP" : "↓ DOWN"}
                            </button>
                            <button
                                type="button"
                                aria-pressed={speakerColorOn}
                                onClick={() => patchActiveStyle({ speakerColor: !speakerColorOn })}
                                className="tpe-sub-chip"
                                data-active={speakerColorOn}
                                title="Toggle Speaker 2 contrast accent colour"
                            >
                                S2
                                {speakerColorOn && (
                                    <span
                                        aria-hidden="true"
                                        className="tpe-sub-s2-dot"
                                        style={{ backgroundColor: trackData.color === "gold" ? SUBTITLE_COLOR_OPTIONS.white.cssColor : SUBTITLE_COLOR_OPTIONS.gold.cssColor }}
                                    />
                                )}
                            </button>
                        </div>

                        <span aria-hidden="true" className="tpe-sub-vdiv" />

                        <div className="tpe-flex-row tpe-sub-chip-group">
                            <button
                                type="button"
                                aria-pressed={showSubtitles}
                                onClick={() => patchActiveStyle({ enabled: !showSubtitles })}
                                className="tpe-sub-chip tpe-sub-vis-btn"
                                data-active={showSubtitles}
                                title={`Toggle ${activeTrack === "secondary" ? "CC 2" : "CC 1"} captions on/off`}
                            >
                                {showSubtitles ? <EyeIcon width={10} height={10} /> : <EyeOffIcon width={10} height={10} />}
                                CC
                            </button>
                            <button
                                type="button"
                                popoverTarget={srtPop.popoverId}
                                aria-expanded={srtPop.open}
                                aria-haspopup="menu"
                                style={srtPop.triggerStyle}
                                className="tpe-sub-chip"
                                data-active={srtPop.open || copiedTranscript || undefined}
                                title="Copy transcript or export/import .SRT files"
                            >
                                {copiedTranscript ? "COPIED ✓" : "SRT ▾"}
                            </button>
                            <div
                                ref={srtMenuRef}
                                id={srtPop.popoverId}
                                popover="auto"
                                data-anchor-pos="top-end"
                                role="menu"
                                aria-label="Subtitle transcript and .SRT actions"
                                style={srtPop.popoverStyle}
                                onToggle={srtPop.onToggle}
                                onClick={stopEventPropagation}
                                className="tpe-popover-surface tpe-flex-col tpe-sub-srt-menu"
                            >
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="tpe-mode-btn tpe-sub-srt-item"
                                    onClick={() => copyTextToClipboard(subtitles.map((s) => s.text).join(" "))}
                                >
                                    Copy Transcript
                                </button>
                                {scopedHasTranslations && (
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="tpe-mode-btn tpe-sub-srt-item"
                                        onClick={() => copyTextToClipboard(subtitles.map((s) => s.translation?.trim()).filter(Boolean).join(" "))}
                                    >
                                        Copy Translation
                                    </button>
                                )}
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="tpe-mode-btn tpe-sub-srt-item"
                                    onClick={() => { downloadSrtFile(draft, activeTrack); hidePopover(srtMenuRef.current); }}
                                >
                                    Export Timeline .SRT
                                </button>
                                {scopedHasTranslations && (
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="tpe-mode-btn tpe-sub-srt-item"
                                        onClick={() => { downloadSrtFile(draft, activeTrack, { translationOnly: true }); hidePopover(srtMenuRef.current); }}
                                    >
                                        Export Translation .SRT
                                    </button>
                                )}
                                <button
                                    type="button"
                                    role="menuitem"
                                    className="tpe-mode-btn tpe-sub-srt-item"
                                    onClick={() => { downloadSourceSrtFile(draft, activeTrack, activeCustomScene?.id ?? null); hidePopover(srtMenuRef.current); }}
                                >
                                    Export Source .SRT
                                </button>
                                {scopedHasTranslations && (
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="tpe-mode-btn tpe-sub-srt-item"
                                        onClick={() => { downloadSourceSrtFile(draft, activeTrack, activeCustomScene?.id ?? null, { translationOnly: true }); hidePopover(srtMenuRef.current); }}
                                    >
                                        Export Translation Source .SRT
                                    </button>
                                )}
                                <button
                                    type="button"
                                    role="menuitem"
                                    disabled={transcribe.isTranscribing}
                                    className="tpe-mode-btn tpe-sub-srt-item"
                                    onClick={() => { hidePopover(srtMenuRef.current); srtInputRef.current?.click(); }}
                                >
                                    Replace from .SRT…
                                </button>
                            </div>
                        </div>
                    </div>

                    {scopedHasTranslations && (() => {
                        const trStyle = trackData.translation;
                        const trSize = resolveSubtitleFontSize({ aspectRatio: ratio, subtitleFontSize: trStyle.fontSize });
                        const rawTrOverrides: SubtitleTranslationStyle = (activeTrack === "secondary" ? draft.secondarySubtitles?.translation : draft.subtitleTranslation) ?? {};
                        const patchTranslationStyle = (next: Partial<SubtitleTranslationStyle>) => {
                            const merged: SubtitleTranslationStyle = { ...rawTrOverrides, ...next };
                            patchActiveStyle({ translation: merged });
                        };
                        const setTrGap = (nextGap: number) => {
                            const clamped = Math.round(clamp(nextGap, SUBTITLE_TRANSLATION_GAP_BOUNDS.min, SUBTITLE_TRANSLATION_GAP_BOUNDS.max));
                            const next: SubtitleTranslationStyle = { ...rawTrOverrides };
                            if (clamped === 0) delete next.gapPx;
                            else next.gapPx = clamped;
                            patchActiveStyle({ translation: Object.keys(next).length ? next : undefined });
                        };
                        return (
                            <div className="tpe-flex-col tpe-sub-tr-section" role="group" aria-label="Attached translation style">
                                <div className="tpe-flex-row tpe-sub-band tpe-sub-tr-band">
                                    <span className="tpe-kicker">TRANSLATION</span>
                                    <span aria-hidden="true" className="tpe-sub-vdiv" />
                                    <div className="tpe-flex-row tpe-sub-shift-group">
                                        <button
                                            type="button"
                                            className="tpe-crop-trim-step tpe-sub-step-btn"
                                            disabled={trStyle.gapPx <= SUBTITLE_TRANSLATION_GAP_BOUNDS.min}
                                            aria-label="Move translation closer to line above"
                                            title="Move translation up 1px (Shift+Click: 10px)"
                                            onClick={(e) => setTrGap(trStyle.gapPx - (e.shiftKey ? 10 : 1))}
                                        >
                                            ↑
                                        </button>
                                        <ScrubPillSlider
                                            label="GAP"
                                            value={trStyle.gapPx}
                                            min={SUBTITLE_TRANSLATION_GAP_BOUNDS.min}
                                            max={SUBTITLE_TRANSLATION_GAP_BOUNDS.max}
                                            step={1}
                                            unit="px"
                                            defaultValue={0}
                                            width="108px"
                                            height="24px"
                                            title="Vertical gap between main line and translation below (- tighter / + lower, Alt+Click resets to 0px)"
                                            onChange={setTrGap}
                                        />
                                        <button
                                            type="button"
                                            className="tpe-crop-trim-step tpe-sub-step-btn"
                                            disabled={trStyle.gapPx >= SUBTITLE_TRANSLATION_GAP_BOUNDS.max}
                                            aria-label="Move translation further below line"
                                            title="Move translation down 1px (Shift+Click: 10px)"
                                            onClick={(e) => setTrGap(trStyle.gapPx + (e.shiftKey ? 10 : 1))}
                                        >
                                            ↓
                                        </button>
                                        {trStyle.gapPx !== 0 && (
                                            <button
                                                type="button"
                                                className="tpe-sub-reset-btn"
                                                aria-label="Reset translation gap to 0px"
                                                title="Reset translation gap to 0px"
                                                onClick={() => setTrGap(0)}
                                            >
                                                ↺
                                            </button>
                                        )}
                                    </div>
                                </div>
                                <div className="tpe-flex-row tpe-sub-band tpe-sub-type-band">
                                    <select
                                        aria-label="Translation font family"
                                        title="Translation font family"
                                        value={trStyle.font}
                                        onChange={(e) => patchTranslationStyle({ font: e.target.value as SubtitleFontId })}
                                        className="tpe-select tpe-sub-select"
                                    >
                                        {SUBTITLE_FONT_ENTRIES.map(([id, opt]) => (
                                            <option key={id} value={id} className="tpe-sub-select-opt">{opt.label}</option>
                                        ))}
                                    </select>
                                    <select
                                        aria-label="Translation backdrop style"
                                        title="Translation backdrop style"
                                        value={trStyle.backdrop}
                                        onChange={(e) => patchTranslationStyle({ backdrop: e.target.value as SubtitleBackdropId })}
                                        className="tpe-select tpe-sub-select"
                                    >
                                        {SUBTITLE_BACKDROP_ENTRIES.map(([id, opt]) => (
                                            <option key={id} value={id} className="tpe-sub-select-opt">{opt.label}</option>
                                        ))}
                                    </select>
                                    <ScrubPillSlider
                                        label="SIZE"
                                        value={trSize}
                                        min={18}
                                        max={56}
                                        unit="px"
                                        accentColor="var(--ui-accent)"
                                        width="90px"
                                        height="24px"
                                        title="Drag or click to set translation font size (18–56px)"
                                        onChange={(v) => { if (v !== trSize) patchTranslationStyle({ fontSize: v }); }}
                                    />
                                </div>
                                <div className="tpe-flex-row tpe-sub-band tpe-sub-format-group">
                                    <button
                                        type="button"
                                        aria-pressed={trStyle.bold}
                                        aria-label="Toggle bold translation"
                                        onClick={() => patchTranslationStyle({ bold: !trStyle.bold })}
                                        className="tpe-sub-bold-btn"
                                        data-active={trStyle.bold}
                                        title={trStyle.bold ? "Bold: ON (click for regular weight)" : "Bold: OFF (click for bold weight)"}
                                    >
                                        B
                                    </button>
                                    <div role="group" aria-label="Translation text colour" className="tpe-flex-row tpe-sub-swatches" title="Translation text colour">
                                        {SUBTITLE_COLOR_ENTRIES.map(([colorId, opt]) => {
                                            const active = trStyle.color === colorId;
                                            return (
                                                <button
                                                    key={colorId}
                                                    type="button"
                                                    aria-pressed={active}
                                                    aria-label={`${opt.label} translation`}
                                                    onClick={() => { if (!active) patchTranslationStyle({ color: colorId }); }}
                                                    className="tpe-sub-swatch-btn"
                                                    data-active={active}
                                                    title={`${opt.label} translation text`}
                                                >
                                                    <span aria-hidden="true" className="tpe-sub-swatch-dot" style={{ backgroundColor: opt.cssColor }} />
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            </div>
                        );
                    })()}
                </div>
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
