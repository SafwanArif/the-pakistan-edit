"use client";

import React, { useCallback, useId, useRef, useState, type ComponentProps } from "react";
import dynamic from "next/dynamic";
import { SOCIAL_ICONS } from "@/config/editorial";
import { UploadIcon, LinkIcon, CloseIcon } from "@/components/icons/TPEIcons";
import { insertTextAtCursor, isActivationKey, isPrimaryPointer, wrapSelectionWithSyntax } from "../utils/domUtils";
import { useMediaQuery } from "../hooks/useMediaQuery";

const LazyEmojiPicker = dynamic(() => import("emoji-picker-react"), { ssr: false });
type EmojiPickerProps = ComponentProps<typeof LazyEmojiPicker>;

const SOURCE_PREFIX_OPTIONS = ["SOURCE:", "REPORT:", "DATA:", "SPEECH:", "EVENT:"] as const;
const IMAGE_CREDIT_OPTIONS = ["PHOTO:", "STILL:", "VIA:", "SOURCE:"] as const;
const VIDEO_CREDIT_OPTIONS = ["CREDIT:", "ARCHIVE:", "FOOTAGE:", "BROADCAST:", "VIA:"] as const;

const PREFIX_TOOLTIPS: Partial<Record<string, string>> = {
    "SOURCE:": "Films, podcasts, documentaries, interviews, and books",
    "REPORT:": "Newspaper exclusives, think-tank papers, and institutional investigations",
    "DATA:": "Macroeconomic figures, sports analytics, and demographic charts",
    "SPEECH:": "Historic addresses, Oxford Union talks, and parliamentary debates",
    "EVENT:": "Press conferences, post-match briefings, summits, and cultural festivals",
    "CREDIT:": "Modern creators, podcasters, photographers, agencies, and fair-dealing attribution",
    "ARCHIVE:": "Classic cinema, historical speeches, retro football, and vintage television",
    "FOOTAGE:": "YouTube podcast episodes, match feeds, pressers, and unscripted camera work",
    "BROADCAST:": "Television news programmes, parliamentary debates, and live studio panels",
    "VIA:": "Viral social clips, fan-shot angles, or secondary reposts where original shooter is unverified",
};

/** Normalizes user-entered custom prefix text, rejecting empty/colon-only strings and avoiding trailing `::`. */
export function normalizeEditorialPrefix(raw: string): string | null {
    const cleaned = raw.toUpperCase().trim().replace(/:+$/, "").trim();
    return cleaned ? `${cleaned}:` : null;
}

/** Shared native HTML `popover="auto"` + CSS Anchor Positioning wiring with per-instance `useId()`. */
export const hidePopover = (el: HTMLElement | null): void => {
    try {
        if (el?.matches(":popover-open")) el.hidePopover();
    } catch { /* popover API unsupported or already closed */ }
};

export function useNativePopover(onOpenChange?: (open: boolean) => void) {
    const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
    const popoverId = `tpe-pop-${uid}`;
    const anchorName = `--tpe-anc-${uid}`;
    const [open, setOpen] = useState(false);

    const onToggle = (e: React.ToggleEvent<HTMLDivElement>) => {
        if (e.target !== e.currentTarget) return;
        const next = e.newState === "open";
        setOpen(next);
        onOpenChange?.(next);
    };

    const hide = useCallback(() => {
        hidePopover(document.getElementById(popoverId));
    }, [popoverId]);

    return {
        hide,
        popoverId,
        open,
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
    fx?: string;
    color?: string;
    effectStyle?: React.CSSProperties;
}

/** Wraps the active selection in `fieldId` with editorial formatting syntax. */
export const FormatButton: React.FC<FormatButtonProps> = ({
    label, syntaxOpen, syntaxClose, fieldId, value, onUpdate, fx, color, effectStyle,
}) => {
    const apply = () => wrapSelectionWithSyntax(fieldId, value ?? "", syntaxOpen, syntaxClose, onUpdate);
    return (
        <button
            type="button"
            aria-label={`Format ${label}`}
            className="tpe-format-btn"
            data-fx={fx}
            style={fx ? undefined : { color, ...effectStyle }}
            onPointerDown={(e) => { if (isPrimaryPointer(e)) { e.preventDefault(); apply(); } }}
            onKeyDown={(e) => { if (isActivationKey(e.key)) { e.preventDefault(); apply(); } }}
        >
            {label}
        </button>
    );
};

/** Lazy-loaded emoji picker popover that inserts into `fieldId` at the caret position. */
export const EmojiToolbar: React.FC<{ fieldId: string; value: string; onUpdate: (val: string) => void; popDirection?: "up" | "down" }> = ({
    fieldId, value, onUpdate, popDirection = "up",
}) => {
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
};

/** Compact always-visible social icon insert strip (keeps mobile keyboard open on pointerDown). */
export const SocialIconBar: React.FC<{ fieldId: string; value: string; onUpdate: (val: string) => void }> = ({
    fieldId, value, onUpdate,
}) => (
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
);

interface PrefixToolbarPublicProps {
    prefix: string;
    onPrefixChange: (p: string) => void;
}

const PrefixToolbar: React.FC<PrefixToolbarPublicProps & { options: readonly string[] }> = ({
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
                {options.map((opt) => (
                    <button
                        key={opt}
                        type="button"
                        aria-pressed={opt === prefix}
                        className="tpe-prefix-btn"
                        title={PREFIX_TOOLTIPS[opt]}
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
                        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                        e.preventDefault();
                        const custom = normalizeEditorialPrefix(e.currentTarget.value);
                        if (custom && custom !== prefix) onPrefixChange(custom);
                        e.currentTarget.value = "";
                        pop.hide();
                    }}
                />
            </div>
        </div>
    );
};

export const SourcePrefixToolbar: React.FC<PrefixToolbarPublicProps> = (props) => <PrefixToolbar {...props} options={SOURCE_PREFIX_OPTIONS} />;
export const ImageCreditToolbar: React.FC<PrefixToolbarPublicProps> = (props) => <PrefixToolbar {...props} options={IMAGE_CREDIT_OPTIONS} />;
export const VideoCreditToolbar: React.FC<PrefixToolbarPublicProps> = (props) => <PrefixToolbar {...props} options={VIDEO_CREDIT_OPTIONS} />;

interface AssetPopoverTrayProps {
    triggerLabel: string;
    triggerTitle?: string;
    dialogLabel: string;
    triggerActive: boolean;
    iconAccent: boolean;
    hasClear: boolean;
    uploadAccept: string;
    uploadLabel: string;
    uploadTitle?: string;
    linkLabel?: string;
    linkPlaceholder?: string;
    clearLabel: string;
    wrapperClassName?: string;
    onUploadFile: (file: File, close: () => void) => void;
    onSubmitLink?: (url: string, close: () => void) => boolean;
    onClear: () => void;
    renderBody: (open: boolean) => React.ReactNode;
}

/** Shared native `popover="auto"` asset upload, optional URL link, clear, and metadata tray for Carousel & Video ribbons. */
export const AssetPopoverTray: React.FC<AssetPopoverTrayProps> = ({
    triggerLabel, triggerTitle, dialogLabel, triggerActive, iconAccent, hasClear,
    uploadAccept, uploadLabel, uploadTitle, linkLabel, linkPlaceholder, clearLabel,
    wrapperClassName, onUploadFile, onSubmitLink, onClear, renderBody,
}) => {
    const [showLinkInput, setShowLinkInput] = useState(false);
    const [urlInput, setUrlInput] = useState("");
    const linkBtnRef = useRef<HTMLButtonElement>(null);
    const tray = useNativePopover((open) => { if (!open) setShowLinkInput(false); });
    const hideTray = tray.hide;

    const submitLink = (): boolean => {
        if (onSubmitLink && onSubmitLink(urlInput, hideTray)) {
            setUrlInput("");
            setShowLinkInput(false);
            return true;
        }
        return false;
    };

    return (
        <div className={wrapperClassName ? `tpe-flex-row ${wrapperClassName} tpe-asset-toolbar` : "tpe-flex-row tpe-asset-toolbar"}>
            <button
                type="button"
                popoverTarget={tray.popoverId}
                aria-label={triggerLabel}
                aria-expanded={tray.open}
                aria-haspopup="dialog"
                className="tpe-asset-btn"
                data-active={triggerActive}
                style={tray.triggerStyle}
                title={triggerTitle}
            >
                <UploadIcon stroke={iconAccent ? "var(--ui-accent)" : "currentColor"} />
            </button>

            <div
                id={tray.popoverId}
                popover="auto"
                role="dialog"
                aria-label={dialogLabel}
                data-anchor-pos="bottom-end"
                className="tpe-popover-surface tpe-flex-col tpe-asset-tray-stack tpe-anchored-tray"
                style={tray.popoverStyle}
                onToggle={tray.onToggle}
            >
                <div className="tpe-flex-row tpe-asset-tray-actions">
                    <label className="tpe-asset-btn tpe-upload-label" title={uploadTitle ?? uploadLabel}>
                        <input type="file" aria-label={uploadLabel} className="tpe-sr-only" accept={uploadAccept} onChange={(e) => { const f = e.target.files?.[0]; if (f) onUploadFile(f, hideTray); e.currentTarget.value = ''; }} />
                        <UploadIcon />
                    </label>
                    {onSubmitLink && (
                        <button ref={linkBtnRef} type="button" aria-pressed={showLinkInput} aria-label={linkLabel} title={linkLabel} onClick={() => setShowLinkInput((v) => !v)} className="tpe-asset-btn" data-active={showLinkInput}><LinkIcon /></button>
                    )}
                    {hasClear && <button type="button" aria-label={clearLabel} title={clearLabel} onClick={onClear} className="tpe-asset-btn tpe-asset-btn-danger"><CloseIcon /></button>}
                </div>

                {onSubmitLink && showLinkInput && (
                    <input
                        type="url"
                        dir="ltr"
                        inputMode="url"
                        enterKeyHint="done"
                        spellCheck={false}
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        autoFocus
                        aria-label={linkLabel}
                        className="tpe-popover-input"
                        placeholder={linkPlaceholder}
                        value={urlInput}
                        onChange={(e) => setUrlInput(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Enter') {
                                e.preventDefault();
                                if (submitLink()) e.currentTarget.blur();
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                setUrlInput("");
                                setShowLinkInput(false);
                                linkBtnRef.current?.focus();
                            }
                        }}
                    />
                )}

                {renderBody(tray.open)}
            </div>
        </div>
    );
};

interface CreditSourceMetaBlockProps {
    creditRow?: {
        prefixControl: React.ReactNode;
        fieldId: string;
        ariaLabel: string;
        placeholder?: string;
        value: string;
        uppercase?: boolean;
        onChange: (value: string) => void;
    };
    sourceRow?: {
        prefixControl: React.ReactNode;
        fieldId: string;
        ariaLabel: string;
        placeholder?: string;
        value: string;
        uppercase?: boolean;
        onChange: (value: string) => void;
    };
    defaultActiveField?: "credit" | "source";
}

/** Shared credit/source metadata inputs + social platform icon bar for Carousel & Video asset trays. */
export const CreditSourceMetaBlock: React.FC<CreditSourceMetaBlockProps> = ({
    creditRow,
    sourceRow,
    defaultActiveField = "source",
}) => {
    const [activeField, setActiveField] = useState<"credit" | "source">(defaultActiveField);
    const targetRow = (activeField === "source" ? (sourceRow ?? creditRow) : (creditRow ?? sourceRow));
    if (!creditRow && !sourceRow) return null;
    const renderRow = (kind: "credit" | "source", row: NonNullable<CreditSourceMetaBlockProps["creditRow"]>) => (
        <div className="tpe-source-row-wrapper">
            {row.prefixControl}
            <input
                id={`input-${row.fieldId}`}
                aria-label={row.ariaLabel}
                dir="auto"
                enterKeyHint="done"
                autoCapitalize="words"
                className={row.uppercase ? "tpe-input-field tpe-uppercase" : "tpe-input-field"}
                placeholder={row.placeholder}
                value={row.value}
                onFocus={() => setActiveField(kind)}
                onChange={(e) => row.onChange(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.currentTarget.blur();
                    }
                }}
            />
        </div>
    );
    return (
        <div className="tpe-flex-col tpe-asset-tray-meta">
            {creditRow && renderRow("credit", creditRow)}
            {sourceRow && renderRow("source", sourceRow)}
            {targetRow && (
                <SocialIconBar
                    fieldId={targetRow.fieldId}
                    value={targetRow.value}
                    onUpdate={targetRow.onChange}
                />
            )}
        </div>
    );
};
