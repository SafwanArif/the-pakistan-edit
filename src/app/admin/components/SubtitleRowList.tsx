"use client";

import React, { useEffect, useRef, useState } from "react";
import { SubtitleSegment, formatTimecode, parseTimeInput, isDualSpeakerCue, round2 } from "@/types/news";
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
    const formatted = formatTimecode(value);
    const { draftText, handleFocus, handleChange, handleBlur, handleKeyDown } = useBufferedInput({
        resetKey: `${label}-${formatted}`,
        onCommit: (raw) => {
            if (raw.trim() === formatted) return;
            const parsed = parseTimeInput(raw);
            if (parsed !== null && Math.abs(parsed - value) > 0.005) onCommit(round2(parsed));
        },
    });
    return (
        <div className="tpe-flex-row tpe-sub-time-group">
            <span className="tpe-sub-time-lbl">{label}</span>
            <button type="button" onClick={() => onCommit(round2(value - 0.1))} className="tpe-mode-btn tpe-sub-nudge-btn" aria-label={`Decrease ${label} by 0.1s`} title="-0.1s">−</button>
            <input
                type="text"
                inputMode="decimal"
                enterKeyHint="done"
                spellCheck={false}
                aria-label={`Subtitle ${label} timecode`}
                value={draftText ?? formatted}
                onFocus={(e) => handleFocus(e, formatted)}
                onChange={(e) => handleChange(e.target.value)}
                onKeyDown={handleKeyDown}
                onBlur={handleBlur}
                className="tpe-tabular-nums tpe-sub-time-edit"
            />
            <button type="button" onClick={() => onCommit(round2(value + 0.1))} className="tpe-mode-btn tpe-sub-nudge-btn" aria-label={`Increase ${label} by 0.1s`} title="+0.1s">+</button>
        </div>
    );
};

/** Compact scrollable list of editable subtitle rows with inline timing, join/insert, dual-speaker, and undo controls. */
export const SubtitleRowList: React.FC<SubtitleRowListProps> = React.memo(({
    segments, onUpdateText, onUpdateTiming, onRemoveSeg, onSeekMedia, onToggleSpeaker, onJoinNext, onInsertAdjacent, onSplitDual, onMergeDual, alteredIds, onUndoRow, deletedNotice, onUndoDelete, onDismissDelete, focusRowId, onDidFocusRow, searchMatchIds, activeSearchRowId, searchScrollNonce,
}) => {
    const [rowPrompt, setRowPrompt] = useState<{ id: string; mode: RowPromptMode } | null>(null);
    const inputRefs = useRef<Record<string, HTMLInputElement | HTMLTextAreaElement | null>>({});
    const rowWrapRefs = useRef<Record<string, HTMLDivElement | null>>({});

    useEffect(() => {
        if (!focusRowId) return;
        const el = inputRefs.current[focusRowId];
        if (el) {
            el.focus();
            el.scrollIntoView({ block: 'nearest' });
            onDidFocusRow?.();
        }
    }, [focusRowId, segments, onDidFocusRow]);

    useEffect(() => {
        if (!activeSearchRowId) return;
        const rowEl = rowWrapRefs.current[activeSearchRowId];
        if (rowEl) rowEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, [activeSearchRowId, searchScrollNonce]);

    const togglePrompt = (id: string, mode: RowPromptMode) =>
        setRowPrompt((prev) => (prev?.id === id && prev.mode === mode ? null : { id, mode }));

    const renderDeletedRow = () => deletedNotice && (
        <div key={`deleted-${deletedNotice.segment.id}`} className="tpe-flex-row tpe-sub-row tpe-sub-deleted-row" role="status">
            <span className="tpe-tabular-nums tpe-sub-time-btn">{formatTimecode(deletedNotice.segment.start)}</span>
            <span dir="auto" className="tpe-sub-deleted-text">Removed &ldquo;{deletedNotice.segment.text}&rdquo;</span>
            {onUndoDelete && (
                <button type="button" onClick={onUndoDelete} className="tpe-mode-btn tpe-sub-undo-btn" title="Restore removed subtitle line">
                    ↶ UNDO
                </button>
            )}
            {onDismissDelete && (
                <button type="button" aria-label="Dismiss removed notice" onClick={onDismissDelete} className="tpe-asset-btn tpe-sub-del-btn" title="Dismiss">
                    ×
                </button>
            )}
        </div>
    );

    return (
        <div onClick={stopEventPropagation} className="tpe-sub-list">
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
                return (
                    <React.Fragment key={seg.id}>
                        {deletedNotice && deletedNotice.index === idx && renderDeletedRow()}
                        <div
                            ref={(el) => {
                                rowWrapRefs.current[seg.id] = el;
                                return () => { delete rowWrapRefs.current[seg.id]; };
                            }}
                            className="tpe-flex-col tpe-sub-row-wrap"
                        >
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
                                    title={onUpdateTiming ? `Jump to ${formatTimecode(seg.start)} & adjust IN/OUT timing` : `Jump to ${formatTimecode(seg.start)}`}
                                >
                                    {formatTimecode(seg.start)}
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
                                {isMultiline ? (
                                    <textarea
                                        ref={(el) => {
                                            inputRefs.current[seg.id] = el;
                                            return () => { delete inputRefs.current[seg.id]; };
                                        }}
                                        dir="auto"
                                        rows={2}
                                        autoCapitalize="sentences"
                                        spellCheck={true}
                                        aria-label={`Dual-speaker subtitle at ${formatTimecode(seg.start)}`}
                                        value={seg.text}
                                        onChange={(e) => onUpdateText(seg.id, e.target.value)}
                                        className="tpe-sub-text-input tpe-sub-dual-input"
                                    />
                                ) : (
                                    <input
                                        ref={(el) => {
                                            inputRefs.current[seg.id] = el;
                                            return () => { delete inputRefs.current[seg.id]; };
                                        }}
                                        type="text"
                                        dir="auto"
                                        enterKeyHint="done"
                                        autoCapitalize="sentences"
                                        spellCheck={true}
                                        aria-label={`Subtitle text at ${formatTimecode(seg.start)}`}
                                        value={seg.text}
                                        onChange={(e) => onUpdateText(seg.id, e.target.value)}
                                        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                        className="tpe-sub-text-input"
                                    />
                                )}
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
                                    onClick={() => { setRowPrompt(null); onRemoveSeg(seg.id); }}
                                    className="tpe-asset-btn tpe-asset-btn-danger tpe-sub-del-btn"
                                    title="Delete subtitle line"
                                >
                                    ×
                                </button>
                            </div>

                            {activeMode === 'time' && onUpdateTiming && (
                                <div className="tpe-flex-row tpe-sub-inline-bar" role="region" aria-label={`Timing for ${formatTimecode(seg.start)}`}>
                                    <InlineTimeInput label="IN" value={seg.start} onCommit={(v) => onUpdateTiming(seg.id, 'start', v)} />
                                    <InlineTimeInput label="OUT" value={seg.end} onCommit={(v) => onUpdateTiming(seg.id, 'end', v)} />
                                    <button type="button" onClick={() => setRowPrompt(null)} className="tpe-mode-btn tpe-sub-util-btn" aria-label="Close timing controls">×</button>
                                </div>
                            )}

                            {activeMode === 'add' && (
                                <div className="tpe-flex-row tpe-sub-inline-bar" role="region" aria-label="Add or join subtitle options">
                                    {canJoinNext && onJoinNext && (
                                        <button type="button" onClick={() => { setRowPrompt(null); onJoinNext(seg.id); }} className="tpe-mode-btn tpe-sub-review-accept">
                                            JOIN NEXT
                                        </button>
                                    )}
                                    {onInsertAdjacent && (
                                        <>
                                            <button type="button" onClick={() => { setRowPrompt(null); onInsertAdjacent(seg.id, 'above'); }} className="tpe-mode-btn tpe-sub-util-btn">
                                                + ABOVE
                                            </button>
                                            <button type="button" onClick={() => { setRowPrompt(null); onInsertAdjacent(seg.id, 'below'); }} className="tpe-mode-btn tpe-sub-util-btn">
                                                + BELOW
                                            </button>
                                        </>
                                    )}
                                    <button type="button" onClick={() => setRowPrompt(null)} className="tpe-mode-btn tpe-sub-util-btn" aria-label="Cancel">×</button>
                                </div>
                            )}

                            {activeMode === 'dual' && (
                                <div className="tpe-flex-row tpe-sub-inline-bar" role="region" aria-label="Dual speaker options">
                                    {onSplitDual && (
                                        <button type="button" onClick={() => { setRowPrompt(null); onSplitDual(seg.id); }} className="tpe-mode-btn tpe-sub-review-accept">
                                            SPLIT LINE
                                        </button>
                                    )}
                                    {canJoinNext && onMergeDual && (
                                        <button type="button" onClick={() => { setRowPrompt(null); onMergeDual(seg.id); }} className="tpe-mode-btn tpe-sub-util-btn">
                                            PAIR NEXT
                                        </button>
                                    )}
                                    <button type="button" onClick={() => setRowPrompt(null)} className="tpe-mode-btn tpe-sub-util-btn" aria-label="Cancel">×</button>
                                </div>
                            )}
                        </div>
                    </React.Fragment>
                );
            })}
            {deletedNotice && deletedNotice.index >= segments.length && renderDeletedRow()}
        </div>
    );
});
SubtitleRowList.displayName = "SubtitleRowList";
