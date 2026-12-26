"use client";

import React from "react";
import type { Draft } from "@/types/carousel";
import { DraftResolver } from "../utils/carouselDataAccessors";
import { EmojiToolbar } from "./EditorialTools";

interface EditorialFieldProps {
    fieldId: string;
    draft: Draft;
    onChange: (d: Draft) => void;
    placeholder?: string;
    isMain?: boolean;
    isCategory?: boolean;
    onFocusField?: (fieldId: string) => void;
}

/** Atomic editorial input/textarea primitive with inline emoji insertion and stable `DraftResolver` updates. */
export const EditorialField: React.FC<EditorialFieldProps> = ({
    fieldId, draft, onChange, placeholder, isMain, isCategory, onFocusField,
}) => {
    const rawVal = DraftResolver.get(fieldId, draft);
    const val = typeof rawVal === "string" ? rawVal : "";
    const handleChange = (newVal: string) => onChange(DraftResolver.set(fieldId, newVal, draft));
    const handleFocus = () => onFocusField?.(fieldId);

    const sharedProps = {
        id: `input-${fieldId}`,
        "aria-label": placeholder || fieldId,
        dir: "auto" as const,
        autoComplete: "off",
        placeholder,
        value: val,
        onFocus: handleFocus,
        className: `tpe-input-field${isCategory ? "" : " tpe-textarea"}${isMain ? " tpe-input-main" : ""}${isCategory || fieldId === "headline" ? " tpe-uppercase" : ""}`,
    };

    return (
        <div className="tpe-flex-row tpe-field-wrap">
            {isCategory ? (
                <input
                    {...sharedProps}
                    enterKeyHint="done"
                    autoCapitalize="characters"
                    spellCheck={false}
                    onChange={(e) => handleChange(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); }}
                />
            ) : (
                <>
                    <textarea
                        {...sharedProps}
                        enterKeyHint="enter"
                        autoCapitalize="sentences"
                        spellCheck={true}
                        onChange={(e) => handleChange(e.target.value)}
                    />
                    <div className="tpe-field-tools">
                        <EmojiToolbar fieldId={fieldId} value={val} onUpdate={handleChange} popDirection="down" />
                    </div>
                </>
            )}
        </div>
    );
};
