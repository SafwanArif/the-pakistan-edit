"use client";

import React, { useEffect, useEffectEvent, useRef, useState } from "react";
import { type SubtitleSegment, formatCentisecondTimecode, formatTimecode, parseTimeInput, isDualSpeakerCue, round2 } from "@/types/news";
import { stopEventPropagation } from "../utils/domUtils";
import { useBufferedInput } from "../hooks/useBufferedInput";

type RowPromptMode = 'time' | 'add' | 'dual';

export interface SubtitleDeletedNotice {
    index: number;
    segment: SubtitleSegment;
}

interface SubtitleRowListProps {
    segments: SubtitleSegment[];
    onUpdateText: (id: string, text: string) => void;
    onUpdateTranslation?: (id: string, translation: string) => void;
    onUpdateTiming?: (id: string, field: 'start' | 'end', nextSec: number) => void;
    onRemoveSeg: (id: string) => void;
    onSeekMedia: (mediaStart: number) => void;
    onToggleSpeaker?: (id: string) => void;
    onJoinNext?: (id: string) => void;
    onInsertAdjacent?: (id: string, position: 'above' | 'below') => void;
    onSplitDual?: (id: string) => void;
    onMergeDual?: (id: string) => void;
    alteredIds?: ReadonlySet<string>;
    onUndoRow?: (id: string) => void;
    deletedNotice?: SubtitleDeletedNotice | null;
    onUndoDelete?: () => void;
    onDismissDelete?: () => void;
    focusRowId?: string | null;
    onDidFocusRow?: () => void;
    searchMatchIds?: ReadonlySet<string>;
    activeSearchRowId?: string | null;
    searchScrollNonce?: number;
}

const InlineTimeInput: React.FC<{
    label: string;
    value: number;
    onCommit: (nextSec: number) => void;
}> = ({ label, value, onCommit }) => {
    const formatted = formatCentisecondTimecode(value);
    const { draftText, handleFocus, baseInputProps } = useBufferedInput({
        resetKey: `${label}-${formatted}`,
        onCommit: (raw) => {
            if (raw.trim() === formatted) return;
            const parsed = parseTimeInput(raw);
            if (parsed !== null && Math.abs(parsed - value) > 0.005) onCommit(round2(parsed));
        },
    });
    return (
        <div className="tpe-flex-row tpe-sub-time-group">
            <span className="tpe-kicker">{label}</span>
            <button type="button" onClick={() => onCommit(round2(value - 0.1))} className="tpe-mode-btn tpe-icon-btn tpe-sub-nudge-btn" data-size="xs" aria-label={`Decrease ${label} by 0.1s`} title="-0.1s">−</button>
            <input
                {...baseInputProps}
                aria-label={`Subtitle ${label} timecode`}
                value={draftText ?? formatted}
                onFocus={(e) => handleFocus(e, formatted)}
                className="tpe-tabular-nums tpe-sub-time-edit"
            />
            <button type="button" onClick={() => onCommit(round2(value + 0.1))} className="tpe-mode-btn tpe-icon-btn tpe-sub-nudge-btn" data-size="xs" aria-label={`Increase ${label} by 0.1s`} title="+0.1s">+</button>
        </div>
    );
};

/** Compact scrollable list of editable subtitle rows with inline timing, join/insert, dual-speaker, and undo controls. */
export const SubtitleRowList: React.FC<SubtitleRowListProps> = ({
    segments, onUpdateText, onUpdateTranslation, onUpdateTiming, onRemoveSeg, onSeekMedia, onToggleSpeaker, onJoinNext, onInsertAdjacent, onSplitDual, onMergeDual, alteredIds, onUndoRow, deletedNotice, onUndoDelete, onDismissDelete, focusRowId, onDidFocusRow, searchMatchIds, activeSearchRowId, searchScrollNonce,
}) => {
    const [rowPrompt, setRowPrompt] = useState<{ id: string; mode: RowPromptMode } | null>(null);
    const [openTrIds, setOpenTrIds] = useState<Record<string, boolean>>({});
    const pendingFocusTrIdRef = useRef<string | null>(null);
    const listRef = useRef<HTMLDivElement>(null);

    const handleRemoveSeg = (segId: string) => {
        setOpenTrIds((prev) => {
            if (!prev[segId]) return prev;
            const next = { ...prev };
            delete next[segId];
            return next;
        });
        onRemoveSeg(segId);
    };

    const notifyDidFocusRow = useEffectEvent(() => onDidFocusRow?.());

    useEffect(() => {
        const targetId = pendingFocusTrIdRef.current;
        if (!targetId) return;
        const el = listRef.current?.querySelector<HTMLTextAreaElement>(`[data-sub-row="${CSS.escape(targetId)}"] .tpe-sub-tr-input`);
        if (el) {
            el.focus();
            el.scrollIntoView({ block: 'nearest' });
            pendingFocusTrIdRef.current = null;
        }
    }, [openTrIds]);

    useEffect(() => {
        if (!focusRowId) return;
        const el = listRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-sub-row="${CSS.escape(focusRowId)}"] .tpe-sub-text-input`);
        if (el) {
            el.focus();
            el.scrollIntoView({ block: 'nearest' });
            notifyDidFocusRow();
        }
    }, [focusRowId, segments]);

    useEffect(() => {
        if (!activeSearchRowId) return;
        const rowEl = listRef.current?.querySelector<HTMLDivElement>(`[data-sub-row="${CSS.escape(activeSearchRowId)}"]`);
        if (rowEl) rowEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, [activeSearchRowId, searchScrollNonce]);

    const togglePrompt = (id: string, mode: RowPromptMode) =>
        setRowPrompt((prev) => (prev?.id === id && prev.mode === mode ? null : { id, mode }));

    const renderDeletedRow = () => deletedNotice && (
        <div key={`deleted-${deletedNotice.segment.id}`} className="tpe-flex-row tpe-sub-row tpe-sub-deleted-row" role="status">
            <span className="tpe-tabular-nums tpe-sub-time-btn">{formatTimecode(deletedNotice.segment.start)}</span>
            <span dir="auto" className="tpe-sub-deleted-text">Removed &ldquo;<bdi dir="auto">{deletedNotice.segment.text}</bdi>&rdquo;</span>
            {onUndoDelete && (
                <button type="button" onClick={onUndoDelete} className="tpe-mode-btn tpe-sub-undo-btn" title="Restore removed subtitle line">
                    ↶ UNDO
                </button>
            )}
            {onDismissDelete && (
                <button type="button" aria-label="Dismiss removed notice" onClick={onDismissDelete} className="tpe-asset-btn tpe-icon-btn tpe-sub-del-btn" title="Dismiss">
                    ×
                </button>
            )}
        </div>
    );

    return (
        <div ref={listRef} onClick={stopEventPropagation} className="tpe-sub-list">
            {segments.map((seg, idx) => {
                const isDual = isDualSpeakerCue(seg.text);
                const isMultiline = isDual || seg.text.includes('\n');
                const nextSeg = segments[idx + 1];
                const canJoinNext = Boolean(nextSeg && !isDual && !isDualSpeakerCue(nextSeg.text));
                const showAddBtn = Boolean(onInsertAdjacent || (canJoinNext && onJoinNext));
                const showDualBtn = Boolean(!isDual && (onSplitDual || (canJoinNext && onMergeDual)));
                const isAltered = Boolean(alteredIds?.has(seg.id));
                const isSearchMatch = Boolean(searchMatchIds?.has(seg.id));
                const isSearchCurrent = activeSearchRowId === seg.id;
                const activeMode = rowPrompt?.id === seg.id ? rowPrompt.mode : null;
                const speaker = seg.speaker === 2 ? 2 : 1;
                const hasTranslation = Boolean(seg.translation && seg.translation.length > 0);
                const showTrRow = Boolean(onUpdateTranslation && (hasTranslation || openTrIds[seg.id]));
                return (
                    <React.Fragment key={seg.id}>
                        {deletedNotice && deletedNotice.index === idx && renderDeletedRow()}
                        <div data-sub-row={seg.id} className="tpe-flex-col tpe-sub-row-wrap">
                            <div
                                className="tpe-flex-row tpe-sub-row"
                                data-altered={isAltered}
                                data-search-match={isSearchMatch}
                                data-search-current={isSearchCurrent}
                            >
                                <button
                                    type="button"
                                    aria-expanded={activeMode === 'time'}
                                    onClick={() => {
                                        onSeekMedia(seg.start);
                                        if (onUpdateTiming) togglePrompt(seg.id, 'time');
                                    }}
                                    className="tpe-tabular-nums tpe-sub-time-btn"
                                    data-active={activeMode === 'time'}
                                    title={onUpdateTiming ? `Jump to ${formatCentisecondTimecode(seg.start)} & adjust IN/OUT timing` : `Jump to ${formatCentisecondTimecode(seg.start)}`}
                                >
                                    {formatCentisecondTimecode(seg.start)}
                                </button>
                                {onToggleSpeaker && !isDual && (
                                    <button
                                        type="button"
                                        onClick={() => onToggleSpeaker(seg.id)}
                                        className="tpe-mode-btn tpe-sub-speaker-btn"
                                        data-speaker={speaker}
                                        title={`Speaker ${speaker} — click to switch S1 / S2`}
                                        aria-label={`Switch speaker at ${formatTimecode(seg.start)} (currently S${speaker})`}
                                    >
                                        S{speaker}
                                    </button>
                                )}
                                <textarea
                                    dir="auto"
                                    rows={isMultiline ? 2 : 1}
                                    enterKeyHint={isMultiline ? "enter" : "done"}
                                    autoCapitalize="sentences"
                                    spellCheck={true}
                                    aria-label={`${isMultiline ? "Dual-speaker subtitle" : "Subtitle text"} at ${formatTimecode(seg.start)}`}
                                    value={seg.text}
                                    onChange={(e) => onUpdateText(seg.id, e.target.value)}
                                    onKeyDown={!isMultiline ? (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } } : undefined}
                                    className="tpe-sub-text-input"
                                />
                                {isAltered && onUndoRow && (
                                    <button
                                        type="button"
                                        onClick={() => { setRowPrompt(null); onUndoRow(seg.id); }}
                                        className="tpe-mode-btn tpe-sub-undo-btn"
                                        title="Undo combine or split on this line"
                                        aria-label={`Undo alteration at ${formatTimecode(seg.start)}`}
                                    >
                                        ↶
                                    </button>
                                )}
                                {onUpdateTranslation && (
                                    <button
                                        type="button"
                                        aria-expanded={showTrRow}
                                        onClick={() => {
                                            if (showTrRow && !hasTranslation) {
                                                setOpenTrIds((prev) => {
                                                    const next = { ...prev };
                                                    delete next[seg.id];
                                                    return next;
                                                });
                                            } else if (!showTrRow) {
                                                pendingFocusTrIdRef.current = seg.id;
                                                setOpenTrIds((prev) => ({ ...prev, [seg.id]: true }));
                                            } else {
                                                const el = listRef.current?.querySelector<HTMLTextAreaElement>(`[data-sub-row="${CSS.escape(seg.id)}"] .tpe-sub-tr-input`);
                                                el?.focus();
                                                el?.scrollIntoView({ block: 'nearest' });
                                            }
                                        }}
                                        className="tpe-mode-btn tpe-sub-pair-btn"
                                        data-active={showTrRow}
                                        title={hasTranslation ? "Focus English translation below this line" : "Add English translation directly underneath this line"}
                                        aria-label={`Translation for subtitle at ${formatTimecode(seg.start)}`}
                                    >
                                        TR
                                    </button>
                                )}
                                {showAddBtn && (
                                    <button
                                        type="button"
                                        aria-expanded={activeMode === 'add'}
                                        onClick={() => togglePrompt(seg.id, 'add')}
                                        className="tpe-mode-btn tpe-sub-pair-btn"
                                        data-active={activeMode === 'add'}
                                        title="Add line above/below or join with next line"
                                        aria-label={`Add or join subtitle at ${formatTimecode(seg.start)}`}
                                    >
                                        +
                                    </button>
                                )}
                                {showDualBtn && (
                                    <button
                                        type="button"
                                        aria-expanded={activeMode === 'dual'}
                                        onClick={() => togglePrompt(seg.id, 'dual')}
                                        className="tpe-mode-btn tpe-sub-pair-btn"
                                        data-active={activeMode === 'dual'}
                                        title="Dual-speaker: split this line or pair with next line (- / -)"
                                        aria-label={`Dual speaker options at ${formatTimecode(seg.start)}`}
                                    >
                                        -/-
                                    </button>
                                )}
                                <button
                                    type="button"
                                    aria-label="Delete subtitle line"
                                    onClick={() => { setRowPrompt(null); handleRemoveSeg(seg.id); }}
                                    className="tpe-asset-btn tpe-asset-btn-danger tpe-icon-btn tpe-sub-del-btn"
                                    title="Delete subtitle line"
                                >
                                    ×
                                </button>
                            </div>

                            {showTrRow && onUpdateTranslation && (
                                <div className="tpe-flex-row tpe-sub-tr-row">
                                    <span className="tpe-sub-tr-badge" aria-hidden="true">TR</span>
                                    <textarea
                                        dir="auto"
                                        rows={seg.translation?.includes('\n') ? 2 : 1}
                                        enterKeyHint="done"
                                        autoCapitalize="sentences"
                                        spellCheck={true}
                                        placeholder="English translation..."
                                        aria-label={`Translation for subtitle at ${formatTimecode(seg.start)}`}
                                        value={seg.translation ?? ""}
                                        onChange={(e) => onUpdateTranslation(seg.id, e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                                e.preventDefault();
                                                e.currentTarget.blur();
                                            }
                                        }}
                                        className="tpe-sub-text-input tpe-sub-tr-input"
                                    />
                                    <button
                                        type="button"
                                        aria-label="Remove translation line"
                                        title="Remove translation line"
                                        onClick={() => {
                                            if (hasTranslation) onUpdateTranslation(seg.id, "");
                                            setOpenTrIds((prev) => {
                                                const next = { ...prev };
                                                delete next[seg.id];
                                                return next;
                                            });
                                        }}
                                        className="tpe-asset-btn tpe-icon-btn tpe-sub-del-btn"
                                    >
                                        ×
                                    </button>
                                </div>
                            )}

                            {activeMode && (activeMode !== 'time' || onUpdateTiming) && (activeMode !== 'dual' || showDualBtn) && (activeMode !== 'add' || showAddBtn) && (
                                <div
                                    className="tpe-flex-row tpe-inset-box tpe-sub-inline-bar"
                                    role="region"
                                    aria-label={activeMode === 'time' ? `Timing for ${formatTimecode(seg.start)}` : activeMode === 'add' ? "Add or join subtitle options" : "Dual speaker options"}
                                >
                                    {activeMode === 'time' && onUpdateTiming && (
                                        <>
                                            <InlineTimeInput label="IN" value={seg.start} onCommit={(v) => onUpdateTiming(seg.id, 'start', v)} />
                                            <InlineTimeInput label="OUT" value={seg.end} onCommit={(v) => onUpdateTiming(seg.id, 'end', v)} />
                                        </>
                                    )}
                                    {activeMode === 'add' && (
                                        <>
                                            {canJoinNext && onJoinNext && (
                                                <button type="button" onClick={() => { setRowPrompt(null); onJoinNext(seg.id); }} className="tpe-mode-btn tpe-sub-review-accept">JOIN NEXT</button>
                                            )}
                                            {onInsertAdjacent && (
                                                <>
                                                    <button type="button" onClick={() => { setRowPrompt(null); onInsertAdjacent(seg.id, 'above'); }} className="tpe-mode-btn tpe-sub-util-btn">+ ABOVE</button>
                                                    <button type="button" onClick={() => { setRowPrompt(null); onInsertAdjacent(seg.id, 'below'); }} className="tpe-mode-btn tpe-sub-util-btn">+ BELOW</button>
                                                </>
                                            )}
                                        </>
                                    )}
                                    {activeMode === 'dual' && (
                                        <>
                                            {onSplitDual && (
                                                <button type="button" onClick={() => { setRowPrompt(null); onSplitDual(seg.id); }} className="tpe-mode-btn tpe-sub-review-accept">SPLIT LINE</button>
                                            )}
                                            {canJoinNext && onMergeDual && (
                                                <button type="button" onClick={() => { setRowPrompt(null); onMergeDual(seg.id); }} className="tpe-mode-btn tpe-sub-util-btn">PAIR NEXT</button>
                                            )}
                                        </>
                                    )}
                                    <button type="button" onClick={() => setRowPrompt(null)} className="tpe-mode-btn tpe-sub-util-btn" aria-label={activeMode === 'time' ? "Close timing controls" : "Cancel"}>×</button>
                                </div>
                            )}
                        </div>
                    </React.Fragment>
                );
            })}
            {deletedNotice && deletedNotice.index >= segments.length && renderDeletedRow()}
        </div>
    );
};
