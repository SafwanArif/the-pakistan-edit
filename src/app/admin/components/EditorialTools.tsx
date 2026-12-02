"use client";

import React, { useCallback, useId, useState, type ComponentProps } from "react";
import dynamic from "next/dynamic";
import { SOCIAL_ICONS } from "@/config/editorial";
import { insertTextAtCursor, isActivationKey, isPrimaryPointer, wrapSelectionWithSyntax } from "../utils/domUtils";
import { useMediaQuery } from "../hooks/useMediaQuery";

const LazyEmojiPicker = dynamic(() => import("emoji-picker-react"), { ssr: false });
type EmojiPickerProps = ComponentProps<typeof LazyEmojiPicker>;

const SOURCE_PREFIX_OPTIONS = ["SOURCE:", "VIA:", "REPORT:", "DATA:"] as const;
const IMAGE_CREDIT_OPTIONS = ["PHOTO:", "STILL:", "VIA:", "SOURCE:"] as const;
const VIDEO_CREDIT_OPTIONS = ["FOOTAGE:", "CLIP:", "VIA:", "COURTESY:"] as const;

/** Normalizes user-entered custom prefix text, rejecting empty/colon-only strings and avoiding trailing `::`. */
export function normalizeEditorialPrefix(raw: string): string | null {
    const cleaned = raw.toUpperCase().trim().replace(/:+$/, "").trim();
    return cleaned ? `${cleaned}:` : null;
}

/** Shared native HTML `popover="auto"` + CSS Anchor Positioning wiring with per-instance `useId()`. */
export function useNativePopover(onOpenChange?: (open: boolean) => void) {
    const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const popoverId = `tpe-pop-${uid}`;
    const anchorName = `--tpe-anc-${uid}`;
    const [open, setOpen] = useState(false);

    const hide = useCallback(() => {
        const el = document.getElementById(popoverId);
        if (el?.matches(":popover-open")) el.hidePopover();
    }, [popoverId]);

    const onToggle = useCallback((e: React.ToggleEvent<HTMLDivElement>) => {
        const next = e.newState === "open";
        setOpen(next);
        onOpenChange?.(next);
    }, [onOpenChange]);

    return {
        popoverId,
        open,
        hide,
        triggerStyle: { anchorName } as React.CSSProperties,
        popoverStyle: { positionAnchor: anchorName } as React.CSSProperties,
        onToggle,
    };
}

interface FormatButtonProps {
    label: string;
    syntaxOpen: string;
    syntaxClose: string;
    fieldId: string;
    value?: string;
    onUpdate: (v: string) => void;
    color: string;
    effectStyle?: React.CSSProperties;
}

/** Wraps the active selection in `fieldId` with editorial formatting syntax. */
export const FormatButton: React.FC<FormatButtonProps> = React.memo(({
    label, syntaxOpen, syntaxClose, fieldId, value, onUpdate, color, effectStyle,
}) => {
    const apply = () => wrapSelectionWithSyntax(fieldId, value ?? "", syntaxOpen, syntaxClose, onUpdate);
    return (
        <button
            type="button"
            aria-label={`Format ${label}`}
            className="tpe-format-btn"
            style={{ color, ...effectStyle }}
            onPointerDown={(e) => { if (isPrimaryPointer(e)) { e.preventDefault(); apply(); } }}
            onKeyDown={(e) => { if (isActivationKey(e.key)) { e.preventDefault(); apply(); } }}
        >
            {label}
        </button>
    );
});
FormatButton.displayName = "FormatButton";

/** Lazy-loaded emoji picker popover that inserts into `fieldId` at the caret position. */
export const EmojiToolbar = React.memo<{ fieldId: string; value: string; onUpdate: (val: string) => void; popDirection?: "up" | "down" }>(
    ({ fieldId, value, onUpdate, popDirection = "up" }) => {
        const pop = useNativePopover();
        const isMobile = useMediaQuery("(max-width: 768px)");

        return (
            <div className="tpe-tool-wrap">
                <button
                    type="button"
                    popoverTarget={pop.popoverId}
                    aria-expanded={pop.open}
                    aria-label="Insert emoji"
                    aria-haspopup="dialog"
                    className="tpe-emoji-btn"
                    data-open={pop.open}
                    style={pop.triggerStyle}
                    onPointerDown={(e) => { if (isPrimaryPointer(e)) e.preventDefault(); }}
                >
                    🙂
                </button>
                <div
                    id={pop.popoverId}
                    popover="auto"
                    role="dialog"
                    aria-label="Emoji picker"
                    data-editorial-popover="true"
                    data-direction={popDirection}
                    className="tpe-popover-surface tpe-editorial-popover tpe-editorial-emoji-pop"
                    style={pop.popoverStyle}
                    onToggle={pop.onToggle}
                >
                    {pop.open && (
                        <LazyEmojiPicker
                            onEmojiClick={(emojiData) => { insertTextAtCursor(fieldId, value, emojiData.emoji, onUpdate); pop.hide(); }}
                            theme={"dark" as EmojiPickerProps["theme"]}
                            emojiStyle={"apple" as EmojiPickerProps["emojiStyle"]}
                            searchPlaceHolder="Search emojis..."
                            lazyLoadEmojis={true}
                            skinTonesDisabled={true}
                            previewConfig={{ showPreview: false }}
                            width={isMobile ? 280 : 320}
                            height={isMobile ? 350 : 400}
                        />
                    )}
                </div>
            </div>
        );
    }
);
EmojiToolbar.displayName = "EmojiToolbar";

/** Compact always-visible social icon insert strip (keeps mobile keyboard open on pointerDown). */
export const SocialIconBar = React.memo<{ fieldId: string; value: string; onUpdate: (val: string) => void }>(
    ({ fieldId, value, onUpdate }) => (
        <div className="tpe-social-grid" role="group" aria-label="Insert social platform icon">
            {SOCIAL_ICONS.map((soc) => {
                const insert = () => insertTextAtCursor(fieldId, value, soc.icon, onUpdate);
                return (
                    <button
                        key={soc.label}
                        type="button"
                        aria-label={`Insert ${soc.label} icon`}
                        title={`Insert ${soc.label} icon`}
                        className="tpe-social-btn"
                        style={{ "--soc-bg": soc.color } as React.CSSProperties}
                        onPointerDown={(e) => { if (isPrimaryPointer(e)) { e.preventDefault(); insert(); } }}
                        onKeyDown={(e) => { if (isActivationKey(e.key)) { e.preventDefault(); insert(); } }}
                    >
                        {soc.logo}
                    </button>
                );
            })}
        </div>
    )
);
SocialIconBar.displayName = "SocialIconBar";

interface PrefixToolbarPublicProps {
    prefix: string;
    onPrefixChange: (p: string) => void;
}

const PrefixToolbar = React.memo<PrefixToolbarPublicProps & { options: readonly string[] }>(({
    prefix, onPrefixChange, options,
}) => {
    const pop = useNativePopover();

    return (
        <div className="tpe-tool-wrap">
            <button
                type="button"
                popoverTarget={pop.popoverId}
                aria-expanded={pop.open}
                aria-label={`Change prefix (${prefix})`}
                aria-haspopup="dialog"
                className="tpe-prefix-toggle"
                style={pop.triggerStyle}
            >
                {prefix}
            </button>
            <div
                id={pop.popoverId}
                popover="auto"
                role="dialog"
                aria-label="Prefix options"
                data-direction="down"
                data-align="start"
                className="tpe-popover-surface tpe-editorial-popover tpe-editorial-prefix-pop"
                style={pop.popoverStyle}
                onToggle={pop.onToggle}
            >
                {pop.open && (
                    <>
                        {options.map((opt) => (
                            <button
                                key={opt}
                                type="button"
                                aria-pressed={opt === prefix}
                                className="tpe-prefix-btn"
                                onClick={(e) => {
                                    e.preventDefault();
                                    if (opt !== prefix) onPrefixChange(opt);
                                    pop.hide();
                                }}
                            >
                                {opt}
                            </button>
                        ))}
                        <input
                            type="text"
                            dir="auto"
                            aria-label="Custom prefix"
                            enterKeyHint="done"
                            autoCapitalize="characters"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder="Custom..."
                            className="tpe-popover-input tpe-popover-input-mt"
                            onKeyDown={(e) => {
                                if (e.key !== "Enter") return;
                                e.preventDefault();
                                const custom = normalizeEditorialPrefix(e.currentTarget.value);
                                if (custom && custom !== prefix) onPrefixChange(custom);
                                pop.hide();
                            }}
                        />
                    </>
                )}
            </div>
        </div>
    );
});
PrefixToolbar.displayName = "PrefixToolbar";

export const SourcePrefixToolbar: React.FC<PrefixToolbarPublicProps> = React.memo((props) => <PrefixToolbar {...props} options={SOURCE_PREFIX_OPTIONS} />);
SourcePrefixToolbar.displayName = "SourcePrefixToolbar";

export const ImageCreditToolbar: React.FC<PrefixToolbarPublicProps> = React.memo((props) => <PrefixToolbar {...props} options={IMAGE_CREDIT_OPTIONS} />);
ImageCreditToolbar.displayName = "ImageCreditToolbar";

export const VideoCreditToolbar: React.FC<PrefixToolbarPublicProps> = React.memo((props) => <PrefixToolbar {...props} options={VIDEO_CREDIT_OPTIONS} />);
VideoCreditToolbar.displayName = "VideoCreditToolbar";
