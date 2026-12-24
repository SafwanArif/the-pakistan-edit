"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FocusEvent, type KeyboardEvent } from "react";

interface UseBufferedInputOptions {
    /** Called on blur / Enter with the uncommitted text when edit was not cancelled. */
    onCommit: (raw: string) => void;
    /** Optional input sanitizer applied on each keystroke (e.g. digits-only). */
    sanitize?: (raw: string) => string;
    /** Optional callback invoked after Enter/Escape exits edit mode (e.g. restore focus). */
    onExit?: () => void;
    /** Optional key whose change discards any active draft buffer (e.g. switching cards). */
    resetKey?: string | number;
    /** Defer `.select()` to next animation frame when focus replaces display text (e.g. stripping `%`). */
    deferSelect?: boolean;
}

/** Shared buffered text-editing hook for numeric & timecode inputs (`P16`, `P37`, `P71`, `P83`). */
export function useBufferedInput({ onCommit, sanitize, onExit, resetKey, deferSelect = false }: UseBufferedInputOptions) {
    const [draftText, setDraftText] = useState<string | null>(null);
    const [prevResetKey, setPrevResetKey] = useState(resetKey);
    const draftTextRef = useRef<string | null>(null);
    const cancelRef = useRef(false);
    const isDirtyRef = useRef(false);
    const selectRafRef = useRef<number | null>(null);

    if (resetKey !== prevResetKey) {
        setPrevResetKey(resetKey);
        if (draftText !== null) setDraftText(null);
    }

    useLayoutEffect(() => {
        draftTextRef.current = null;
        cancelRef.current = false;
        isDirtyRef.current = false;
    }, [resetKey]);

    useEffect(() => () => {
        if (selectRafRef.current !== null) cancelAnimationFrame(selectRafRef.current);
    }, []);

    const startEdit = (initialValue: string) => {
        cancelRef.current = false;
        isDirtyRef.current = false;
        draftTextRef.current = initialValue;
        setDraftText(initialValue);
    };

    const clearEdit = () => {
        cancelRef.current = false;
        isDirtyRef.current = false;
        draftTextRef.current = null;
        setDraftText(null);
    };

    const handleFocus = (e: FocusEvent<HTMLInputElement>, initialValue?: string) => {
        cancelRef.current = false;
        isDirtyRef.current = false;
        if (initialValue !== undefined) {
            draftTextRef.current = initialValue;
            setDraftText(initialValue);
        }
        const el = e.currentTarget;
        if (deferSelect) {
            if (selectRafRef.current !== null) cancelAnimationFrame(selectRafRef.current);
            selectRafRef.current = requestAnimationFrame(() => {
                selectRafRef.current = null;
                if (document.activeElement === el) el.select();
            });
        } else {
            el.select();
        }
    };

    const handleChange = (raw: string) => {
        const next = sanitize ? sanitize(raw) : raw;
        isDirtyRef.current = true;
        draftTextRef.current = next;
        setDraftText(next);
    };

    const handleBlur = () => {
        if (cancelRef.current) {
            cancelRef.current = false;
            isDirtyRef.current = false;
            draftTextRef.current = null;
            setDraftText(null);
            return;
        }
        const raw = draftTextRef.current;
        const wasDirty = isDirtyRef.current;
        isDirtyRef.current = false;
        if (raw === null) return;
        draftTextRef.current = null;
        setDraftText(null);
        if (wasDirty) onCommit(raw);
    };

    const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") {
            e.preventDefault();
            e.currentTarget.blur();
            onExit?.();
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            cancelRef.current = true;
            isDirtyRef.current = false;
            draftTextRef.current = null;
            setDraftText(null);
            e.currentTarget.blur();
            onExit?.();
        }
    };

    const baseInputProps = {
        type: "text" as const,
        inputMode: "decimal" as const,
        enterKeyHint: "done" as const,
        spellCheck: false,
        autoCorrect: "off",
        autoCapitalize: "off",
        autoComplete: "off",
        onChange: (e: ChangeEvent<HTMLInputElement>) => handleChange(e.target.value),
        onBlur: handleBlur,
        onKeyDown: handleKeyDown,
    };

    return { draftText, isEditing: draftText !== null, startEdit, clearEdit, handleFocus, handleChange, handleBlur, handleKeyDown, baseInputProps };
}
