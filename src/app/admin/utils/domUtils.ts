let pendingSelectionRaf: number | null = null;

const getTextInputByFieldId = (fieldId: string): HTMLInputElement | HTMLTextAreaElement | null => {
    const el: unknown = document.getElementById(`input-${fieldId}`);
    if (!el || typeof el !== "object") return null;
    if ((typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement)
        || (typeof HTMLTextAreaElement !== "undefined" && el instanceof HTMLTextAreaElement)) return el;
    const stub = el as { value?: unknown; selectionStart?: unknown };
    return typeof stub.value === "string" && typeof stub.selectionStart === "number" ? (el as HTMLInputElement) : null;
};

const restoreInputSelection = (el: HTMLInputElement | HTMLTextAreaElement, start: number, end: number) => {
    if (pendingSelectionRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(pendingSelectionRaf);
    }
    pendingSelectionRaf = requestAnimationFrame(() => {
        pendingSelectionRaf = null;
        if (!document.contains(el)) return;
        el.focus();
        try {
            el.setSelectionRange(start, end);
        } catch { /* input became disabled or non-selectable */ }
    });
};

/** Inserts text at the active cursor position and restores selection focus. */
export const insertTextAtCursor = (fieldId: string, value: string, textToInsert: string, onUpdate: (newVal: string) => void) => {
    const el = getTextInputByFieldId(fieldId);
    if (el && typeof el.selectionStart === "number") {
        const liveVal = el.value;
        const start = el.selectionStart;
        const end = el.selectionEnd ?? start;
        onUpdate(liveVal.substring(0, start) + textToInsert + liveVal.substring(end));
        const newPos = start + textToInsert.length;
        restoreInputSelection(el, newPos, newPos);
    } else {
        onUpdate(value ? `${value} ${textToInsert}` : textToInsert);
    }
};

const countTrailingRun = (str: string, ch: string): number => {
    let n = 0;
    for (let i = str.length - 1; i >= 0 && str[i] === ch; i--) n++;
    return n;
};

const countLeadingRun = (str: string, ch: string): number => {
    let n = 0;
    for (let i = 0; i < str.length && str[i] === ch; i++) n++;
    return n;
};

const hasBalancedOuterWrap = (inner: string, open: string, close: string): boolean => {
    const lo = open.toLowerCase();
    const lc = close.toLowerCase();
    const li = inner.toLowerCase();
    if (lo === lc) {
        let count = 0;
        let idx = 0;
        while ((idx = li.indexOf(lo, idx)) !== -1) {
            if (lo === "*" && (li[idx - 1] === "*" || li[idx + 1] === "*")) {
                idx++;
                continue;
            }
            count++;
            idx += lo.length;
        }
        return count === 0;
    }
    return !li.includes(lc);
};

/**
 * Toggles inline formatting markers (e.g. ==...==, **...**) around the active text selection
 * to avoid duplicate nested markers. Slices live `el.value` so Android IME composition indices never drift.
 */
export const wrapSelectionWithSyntax = (fieldId: string, _value: string, syntaxOpen: string, syntaxClose: string, onUpdate: (newVal: string) => void) => {
    const el = getTextInputByFieldId(fieldId);
    if (!el || typeof el.selectionStart !== "number" || typeof el.selectionEnd !== "number") return;

    const liveVal = el.value;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (start === end) return;
    const selection = liveVal.substring(start, end);
    const lowerSelection = selection.toLowerCase();
    const lowerOpen = syntaxOpen.toLowerCase();
    const lowerClose = syntaxClose.toLowerCase();
    const isSingleStar = syntaxOpen === "*" && syntaxClose === "*";

    // 1. If selection ITSELF is wrapped in a single matching pair of markers, toggle them OFF
    const selfWrapped = selection.length > syntaxOpen.length + syntaxClose.length
        && lowerSelection.startsWith(lowerOpen)
        && lowerSelection.endsWith(lowerClose)
        && (!isSingleStar || (countLeadingRun(selection, "*") % 2 === 1 && countTrailingRun(selection, "*") % 2 === 1));
    if (selfWrapped) {
        const innerText = selection.substring(syntaxOpen.length, selection.length - syntaxClose.length);
        if (hasBalancedOuterWrap(innerText, syntaxOpen, syntaxClose)) {
            onUpdate(liveVal.substring(0, start) + innerText + liveVal.substring(end));
            restoreInputSelection(el, start, start + innerText.length);
            return;
        }
    }

    // 2. If the SURROUNDING text is the exact markers (distinguishing `*` vs `**`), toggle them OFF
    const prefix = liveVal.substring(0, start);
    const suffix = liveVal.substring(end);
    const surroundWrapped = prefix.toLowerCase().endsWith(lowerOpen)
        && suffix.toLowerCase().startsWith(lowerClose)
        && (!isSingleStar || (countTrailingRun(prefix, "*") % 2 === 1 && countLeadingRun(suffix, "*") % 2 === 1));
    if (surroundWrapped) {
        onUpdate(prefix.substring(0, prefix.length - syntaxOpen.length) + selection + suffix.substring(syntaxClose.length));
        restoreInputSelection(el, start - syntaxOpen.length, end - syntaxOpen.length);
        return;
    }

    // 3. Otherwise, toggle them ON
    onUpdate(prefix + syntaxOpen + selection + syntaxClose + suffix);
    restoreInputSelection(el, start + syntaxOpen.length, end + syntaxOpen.length);
};

/** Safely acquires pointer capture without throwing on synthetic/cancelled touch edges. */
export const safeSetPointerCapture = (el: Element | null, pointerId: number): void => {
    if (!el) return;
    try { el.setPointerCapture(pointerId); }
    catch { /* pointer already inactive or synthetic */ }
};

/** Safely releases pointer capture without throwing when capture was already lost by the browser. */
export const safeReleasePointerCapture = (el: Element | null, pointerId: number): void => {
    if (!el) return;
    try { if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId); }
    catch { /* capture already released */ }
};

export const isPrimaryPointer = (e: { pointerType: string; button: number }): boolean => e.pointerType !== "mouse" || e.button === 0;
export const isActivationKey = (key: string): boolean => key === "Enter" || key === " ";
export const stopEventPropagation = (e: { stopPropagation: () => void }): void => e.stopPropagation();

/** Fast zero-allocation text update on a single-text-node DOM element (avoids `textContent` node teardown at 120Hz). */
export const setTextFast = (el: Element | null, text: string): void => {
    if (!el) return;
    if (el.childNodes.length === 1 && el.firstChild?.nodeType === 3) el.firstChild.nodeValue = text;
    else el.textContent = text;
};

/** Resolves Arrow/Home/End/Delete keyboard adjustments for ARIA `role="slider"` controls. */
export const resolveSliderKeyValue = (
    e: { key: string; shiftKey?: boolean },
    current: number,
    min: number,
    max: number,
    step: number,
    shiftStep: number,
    resetValue?: number
): number | null => {
    const delta = e.shiftKey ? shiftStep : step;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") return Math.min(max, Math.max(min, current + delta));
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") return Math.min(max, Math.max(min, current - delta));
    if (e.key === "Home") return min;
    if (e.key === "End") return max;
    if ((e.key === "Backspace" || e.key === "Delete") && resetValue !== undefined) return resetValue;
    return null;
};

/** Returns true when a click target belongs to an interactive nested control so card-level seek delegates cleanly. */
export const isInteractiveTarget = (target: EventTarget | null): boolean =>
    typeof Element !== "undefined"
    && target instanceof Element
    && Boolean(target.closest("button, input, textarea, select, label, a, [role='slider'], [popover]"));

/** Validates media URLs before clearing/replacing loaded studio assets (rejects `javascript:` and malformed hosts). */
export const isSafeMediaUrl = (raw: string, allowDataOrBlob = false): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (/^\/(?!\/)\S+$/.test(trimmed)) return true;
    if (/^https?:\/\//i.test(trimmed)) {
        if (!URL.canParse(trimmed)) return false;
        const parsed = new URL(trimmed);
        return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
    }
    if (allowDataOrBlob) {
        if (/^data:image\/(?:png|jpe?g|webp|avif|gif|apng|bmp|x-icon|vnd\.microsoft\.icon|heic|heif);base64,/i.test(trimmed)) return true;
        if (/^blob:https?:\/\/\S+$/i.test(trimmed)) return true;
    }
    return false;
};

const TOP_LAYER_OPEN_SELECTOR = "dialog[open], [popover]:not([popover='manual']):popover-open";
/** Returns true when a modal `<dialog>` or non-manual top-layer popover is currently open (guarded for older engines). */
export const hasOpenTopLayer = (): boolean => {
    try {
        return Boolean(document.querySelector(TOP_LAYER_OPEN_SELECTOR));
    } catch {
        return Boolean(document.querySelector("dialog[open]"));
    }
};

/** Shared WAI-ARIA roving-tabindex keyboard handler for horizontal `role="tablist"` controls. */
export const handleTabKeyDown = (
    e: { key: string; preventDefault: () => void },
    idx: number,
    count: number,
    onSelect: (nextIdx: number) => void
): void => {
    if (count <= 0) return;
    let nextIdx = idx;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;
    else return;
    e.preventDefault();
    onSelect(nextIdx);
};

/** Blurs a single-line input on Enter (ignoring IME composition so Urdu keyboards stay uninterrupted). */
export const blurOnEnter = (e: { key: string; nativeEvent?: { isComposing?: boolean }; currentTarget: HTMLElement }): void => {
    if (e.key === "Enter" && !e.nativeEvent?.isComposing) e.currentTarget.blur();
};

/** Blurs a textarea on unmodified Enter while preserving Shift+Enter newlines and IME composition. */
export const blurOnSingleLineEnter = (e: { key: string; shiftKey?: boolean; nativeEvent?: { isComposing?: boolean }; preventDefault: () => void; currentTarget: HTMLElement }): void => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent?.isComposing) {
        e.preventDefault();
        e.currentTarget.blur();
    }
};
