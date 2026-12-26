"use client";

import React from "react";
import { formatTimecode, type FillerSuggestion } from "@/types/news";

const renderDiffPreview = (s: FillerSuggestion): React.ReactNode => {
    const isSpacing = s.kind === "spacing";
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    s.ranges.forEach((r, idx) => {
        if (r.start > cursor) parts.push(s.beforeText.slice(cursor, r.start));
        parts.push(
            isSpacing ? (
                <mark key={idx} className="tpe-sub-review-space" title="Tight Nastaliq spacing — click +3 SPACES to widen">⎵</mark>
            ) : (
                <del key={idx} className="tpe-sub-review-del">{s.beforeText.slice(r.start, r.end)}</del>
            )
        );
        cursor = r.end;
    });
    if (cursor < s.beforeText.length) parts.push(s.beforeText.slice(cursor));
    return parts;
};

interface SubtitleCleanupCardProps {
    suggestion: FillerSuggestion;
    reviewIdx: number;
    pendingCount: number;
    cleanupEdit: { segmentId: string; text: string } | null;
    canUndo: boolean;
    onSeek: (startSec: number) => void;
    onPrev: () => void;
    onNext: () => void;
    onDone: () => void;
    onChangeEdit: (next: { segmentId: string; text: string } | null) => void;
    onSaveEdit: (s: FillerSuggestion) => void;
    onAccept: (s: FillerSuggestion) => void;
    onKeep: (s: FillerSuggestion) => void;
    onUndo: () => void;
    onRemoveAll: () => void;
}

/** Interactive filler & stutter cleanup card with diff preview, inline edit, and undo. */
export const SubtitleCleanupCard: React.FC<SubtitleCleanupCardProps> = ({
    suggestion, reviewIdx, pendingCount, cleanupEdit, canUndo,
    onSeek, onPrev, onNext, onDone, onChangeEdit, onSaveEdit, onAccept, onKeep, onUndo, onRemoveAll,
}) => {
    const isEditing = cleanupEdit?.segmentId === suggestion.segmentId;
    const isSpacing = suggestion.kind === "spacing";
    return (
        <div className="tpe-deck-surface tpe-flex-col tpe-sub-review-card" role="region" aria-label={isSpacing ? "Urdu spacing review" : "Filler cleanup review"}>
            <div className="tpe-flex-row tpe-sub-review-head">
                <span className="tpe-tabular-nums tpe-sub-review-count">
                    {isSpacing ? "SPACING" : "CLEANUP"} {Math.min(reviewIdx + 1, pendingCount)} / {pendingCount} · {formatTimecode(suggestion.start)}
                </span>
                <div className="tpe-flex-row tpe-sub-review-nav">
                    <button type="button" aria-label="Jump playhead to this cue" onClick={() => onSeek(suggestion.start)} className="tpe-mode-btn tpe-sub-util-btn" title="Jump playhead to this cue">▶</button>
                    {pendingCount > 1 && (
                        <>
                            <button type="button" aria-label="Previous suggestion" onClick={onPrev} className="tpe-mode-btn tpe-sub-util-btn">←</button>
                            <button type="button" aria-label="Next suggestion" onClick={onNext} className="tpe-mode-btn tpe-sub-util-btn">→</button>
                        </>
                    )}
                    <button type="button" onClick={onDone} className="tpe-mode-btn tpe-sub-util-btn">DONE</button>
                </div>
            </div>
            {isEditing ? (
                <input
                    type="text"
                    dir="auto"
                    autoFocus
                    enterKeyHint="done"
                    autoCapitalize="sentences"
                    spellCheck={true}
                    aria-label={`Edit subtitle at ${formatTimecode(suggestion.start)}`}
                    value={cleanupEdit.text}
                    onChange={(e) => onChangeEdit({ segmentId: suggestion.segmentId, text: e.target.value })}
                    onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === 'Enter') { e.preventDefault(); onSaveEdit(suggestion); }
                        else if (e.key === 'Escape') { e.preventDefault(); onChangeEdit(null); }
                    }}
                    className="tpe-sub-review-input"
                />
            ) : (
                <div dir="auto" data-kind={isSpacing ? "spacing" : undefined} className="tpe-sub-review-diff">{renderDiffPreview(suggestion)}</div>
            )}
            <div className="tpe-flex-row tpe-sub-review-actions">
                {isEditing ? (
                    <>
                        <button type="button" onClick={() => onSaveEdit(suggestion)} className="tpe-mode-btn tpe-sub-review-accept">SAVE</button>
                        <button type="button" onClick={() => onChangeEdit(null)} className="tpe-mode-btn tpe-sub-util-btn">CANCEL</button>
                    </>
                ) : (
                    <>
                        <button type="button" onClick={() => onAccept(suggestion)} className="tpe-mode-btn tpe-sub-review-accept">{isSpacing ? "+3 SPACES" : "REMOVE"}</button>
                        <button type="button" onClick={() => onKeep(suggestion)} className="tpe-mode-btn tpe-sub-util-btn">KEEP</button>
                        <button type="button" onClick={() => onChangeEdit({ segmentId: suggestion.segmentId, text: suggestion.beforeText })} className="tpe-mode-btn tpe-sub-util-btn">EDIT</button>
                        {canUndo && (
                            <button type="button" onClick={onUndo} className="tpe-mode-btn tpe-sub-util-btn" title="Undo last cleanup action">↶ UNDO</button>
                        )}
                        {pendingCount > 1 && (
                            <button type="button" onClick={onRemoveAll} className="tpe-mode-btn tpe-sub-util-btn">{isSpacing ? `FIX ALL (${pendingCount})` : `REMOVE ALL (${pendingCount})`}</button>
                        )}
                    </>
                )}
            </div>
        </div>
    );
};
