"use client";

import React, { useEffect, useRef, useState } from "react";
import { clamp } from "@/utils/primitives";
import { isPrimaryPointer, resolveSliderKeyValue, safeReleasePointerCapture, safeSetPointerCapture } from "../utils/domUtils";
import { useBufferedInput } from "../hooks/useBufferedInput";
import { useSafeRaf } from "../hooks/useTimelinePrimitives";

interface ScrubPillSliderProps {
    label: string;
    value: number;
    min: number;
    max: number;
    step?: number;
    unit?: string;
    defaultValue?: number;
    disabled?: boolean;
    accentColor?: string;
    width?: string;
    height?: string;
    resetKey?: string | number;
    title?: string;
    onChange: (next: number) => void;
}

const getStepDecimals = (step: number): number =>
    step > 0 && step < 1 ? Math.min(3, Math.ceil(-Math.log10(step) - 1e-9)) : 0;

const snapToStep = (raw: number, min: number, max: number, step: number): number => {
    const clamped = clamp(raw, min, max);
    if (!Number.isFinite(step) || step <= 0 || step === 1) return Math.round(clamped);
    const decimals = getStepDecimals(step);
    if (decimals > 0) return Number(clamp(Math.round(clamped / step) * step, min, max).toFixed(decimals));
    return clamp(min + Math.round((clamped - min) / step) * step, min, max);
};

/** Parses typed scrub-pill input, stripping unit suffixes (`ms`, `px`, `%`, `s`), clamping to `[min, max]`, and snapping to `step`. */
export function parseScrubPillInput(raw: string, min: number, max: number, step = 1): number | null {
    const cleaned = raw.trim().replace(/\s*(?:ms|px|%|s)\s*$/i, "").trim();
    if (!cleaned) return null;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? snapToStep(clamp(parsed, min, max), min, max, step) : null;
}

/** 2026/2027 Fused Scrub-Bar: layers label, GPU-composited proportional fill track, and tabular readout in one compact pill. */
export const ScrubPillSlider: React.FC<ScrubPillSliderProps> = ({
    label,
    value,
    min,
    max,
    step = 1,
    unit = "%",
    defaultValue,
    disabled = false,
    accentColor = "var(--ui-accent)",
    width = "96px",
    height = "24px",
    resetKey,
    title,
    onChange,
}) => {
    const [isDragging, setIsDragging] = useState(false);
    const pillRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<{ pointerId: number; startX: number; startVal: number; lastEmitted: number; moved: boolean; lastShift: boolean } | null>(null);

    const safeVal = Number.isFinite(value) ? clamp(value, min, max) : min;
    const decimals = getStepDecimals(step);
    const displayVal = snapToStep(safeVal, min, max, step);
    const formattedVal = decimals > 0 ? displayVal.toFixed(decimals) : String(displayVal);
    const span = Math.max(step > 0 ? step : 1, max - min);
    const dragSpan = Math.min(span, step * 100);
    const pct = max <= min ? 100 : clamp(((displayVal - min) / span) * 100, 0, 100);
    const pillStyle = { width, height, "--pill-accent": accentColor } as React.CSSProperties;
    const resetVal = defaultValue !== undefined ? snapToStep(defaultValue, min, max, step) : undefined;

    const scheduleFocus = useSafeRaf();
    const buffered = useBufferedInput({
        resetKey: disabled ? "disabled" : (resetKey ?? 0),
        onCommit: (raw) => {
            const parsed = parseScrubPillInput(raw, min, max, step);
            if (parsed !== null && parsed !== displayVal) onChange(parsed);
        },
        onExit: () => scheduleFocus(() => pillRef.current?.focus()),
    });

    const [prevDisabled, setPrevDisabled] = useState(disabled);
    if (disabled !== prevDisabled) {
        setPrevDisabled(disabled);
        if (disabled && isDragging) setIsDragging(false);
    }

    useEffect(() => {
        if (disabled) dragRef.current = null;
    }, [disabled]);

    const cancelDrag = (pointerId?: number) => {
        const state = dragRef.current;
        if (!state || (pointerId !== undefined && state.pointerId !== pointerId)) return;
        dragRef.current = null;
        setIsDragging(false);
    };

    if (buffered.isEditing && !disabled) {
        return (
            <input
                {...buffered.baseInputProps}
                autoFocus
                aria-label={`${label} numeric value`}
                className="tpe-tabular-nums tpe-scrub-pill-input"
                style={pillStyle}
                value={buffered.draftText ?? ""}
                onFocus={buffered.handleFocus}
            />
        );
    }

    return (
        <div
            ref={pillRef}
            dir="ltr"
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-label={label}
            aria-disabled={disabled || undefined}
            aria-valuemin={min}
            aria-valuemax={max}
            aria-valuenow={displayVal}
            aria-valuetext={`${formattedVal}${unit}`}
            className="tpe-scrubber tpe-scrub-pill"
            data-dragging={isDragging}
            data-disabled={disabled || undefined}
            title={title || `${label}: drag to scrub (Shift fine, click to type${resetVal !== undefined ? ", Alt+Click to reset" : ""})`}
            style={pillStyle}
            onPointerDown={(e) => {
                if (disabled || !isPrimaryPointer(e) || dragRef.current) return;
                safeSetPointerCapture(e.currentTarget, e.pointerId);
                dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startVal: safeVal, lastEmitted: displayVal, moved: false, lastShift: e.shiftKey };
            }}
            onPointerMove={(e) => {
                const state = dragRef.current;
                if (!state || e.pointerId !== state.pointerId) return;
                if (disabled) { cancelDrag(e.pointerId); return; }
                const dx = e.clientX - state.startX;
                if (!state.moved && Math.abs(dx) > 3) {
                    state.moved = true;
                    setIsDragging(true);
                }
                if (!state.moved) return;
                if (e.shiftKey !== state.lastShift) {
                    state.startX = e.clientX;
                    state.startVal = state.lastEmitted;
                    state.lastShift = e.shiftKey;
                    return;
                }
                const speed = e.shiftKey ? 0.25 : 1;
                const raw = clamp(state.startVal + (dx / 120) * dragSpan * speed, min, max);
                const next = snapToStep(raw, min, max, step);
                if (next !== state.lastEmitted) {
                    state.lastEmitted = next;
                    onChange(next);
                }
            }}
            onPointerUp={(e) => {
                const state = dragRef.current;
                if (!state || e.pointerId !== state.pointerId) return;
                dragRef.current = null;
                if (state.moved) setIsDragging(false);
                safeReleasePointerCapture(e.currentTarget, e.pointerId);
                if (!state.moved) {
                    if (e.altKey && resetVal !== undefined) {
                        if (resetVal !== displayVal) onChange(resetVal);
                    } else {
                        buffered.startEdit(formattedVal);
                    }
                }
            }}
            onPointerCancel={(e) => cancelDrag(e.pointerId)}
            onLostPointerCapture={() => cancelDrag()}
            onKeyDown={(e) => {
                if (disabled) return;
                if (e.key === "Enter") {
                    e.preventDefault();
                    buffered.startEdit(formattedVal);
                    return;
                }
                const rawNext = resolveSliderKeyValue(e, displayVal, min, max, step, step * 5, resetVal);
                if (rawNext === null) return;
                const next = snapToStep(rawNext, min, max, step);
                e.preventDefault();
                if (next !== displayVal) onChange(next);
            }}
        >
            {/* Proportional fill track behind label & readout (GPU scaleX + GPU translate3d edge cap) */}
            <div className="tpe-scrub-pill-fill" data-dragging={isDragging} style={{ transform: `scaleX(${pct / 100})` }} />
            {pct > 0 && pct < 100 && (
                <div className="tpe-scrub-pill-edge-wrap" data-dragging={isDragging} style={{ transform: `translate3d(${pct}%, 0, 0)` }}>
                    <div className="tpe-scrub-pill-edge" />
                </div>
            )}
            <div className="tpe-scrub-pill-content">
                <span className="tpe-scrub-pill-label">{label}</span>
                <span className="tpe-tabular-nums tpe-scrub-pill-val">
                    {formattedVal}{unit}
                </span>
            </div>
        </div>
    );
};
