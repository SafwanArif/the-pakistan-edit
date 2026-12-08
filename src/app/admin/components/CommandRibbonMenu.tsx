"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import type { PostMode } from "@/types/news";
import { CarouselIcon, VideoIcon } from "@/components/icons/TPEIcons";
import { TPEVectorLogo, type LogoMotionConfig } from "@/components/templates/TPEVectorLogo";

export interface CommandHistoryItem {
    id: string;
    label: string;
    timestamp: number;
    index: number;
    isCurrent: boolean;
    isFuture: boolean;
    canRevertIndividual: boolean;
}

export interface CommandHistoryController {
    items: readonly CommandHistoryItem[];
    canUndo: boolean;
    canRedo: boolean;
    onUndo: () => void;
    onRedo: () => void;
    onJumpTo: (index: number) => void;
    onRevertItem: (index: number) => void;
    onOpenHistory?: () => void;
}

interface CommandRibbonMenuProps {
    mode: PostMode;
    onModeChange: (mode: PostMode) => void;
    onReset?: () => void | Promise<void>;
    disabled?: boolean;
    history?: CommandHistoryController;
}

const STUDIO_MODES: readonly { id: PostMode; label: string; title: string }[] = [
    { id: "carousel", label: "CAROUSEL MODE", title: "Switch to Carousel Mode" },
    { id: "video", label: "VIDEO MODE", title: "Switch to Video Mode" },
];

const FX_GLOSSARY_ITEMS: readonly [token: string, label: string, fx: string][] = [
    ['==text==', 'Gold Text', 'gold'],
    ['**text**', 'Bold', 'bold'],
    ['*text*', 'Italic', 'italic'],
    ['~~text~~', 'Green Text', 'green'],
    ['^^text^^', 'Black Label Box', 'black'],
    ['&&text&&', 'White Label Box', 'white'],
];

const formatHistoryTime = (timestamp: number): string => {
    if (!timestamp || timestamp <= 0) return "START";
    const d = new Date(timestamp);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
};

/** Brand logo trigger and native top-layer popover menu for studio mode switching, formatting glossary, draft reset, and edit History. */
export const CommandRibbonMenu: React.FC<CommandRibbonMenuProps> = React.memo(({ mode, onModeChange, onReset, disabled = false, history }) => {
    const menuId = useId();
    const menuRef = useRef<HTMLDivElement>(null);
    const [isOpen, setIsOpen] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const [activeTab, setActiveTab] = useState<"menu" | "history">("menu");
    const [animationNonce, setAnimationNonce] = useState(0);

    useEffect(() => {
        if (disabled && menuRef.current?.matches(":popover-open")) menuRef.current.hidePopover();
    }, [disabled]);

    const logoMotionConfig: LogoMotionConfig = { previewNonce: animationNonce };

    const handleReset = () => {
        if (!onReset) return;
        if (!confirmReset) { setConfirmReset(true); return; }
        setConfirmReset(false);
        menuRef.current?.hidePopover();
        void Promise.resolve(onReset()).catch((err) => console.error("RESET_DRAFT_ERROR:", err));
    };

    const effectiveOpen = isOpen && !disabled;
    const triggerLabel = effectiveOpen ? "Close mode, history, and draft menu" : "Open mode, history, and draft menu";
    const modeLabel = mode === "carousel" ? "CAROUSEL" : "VIDEO";
    const resolvedTab = history ? activeTab : "menu";
    const editCount = history ? Math.max(0, history.items.length - 1) : 0;

    return (
        <div className="tpe-rel tpe-ribbon-menu">
            <button
                type="button"
                disabled={disabled}
                popoverTarget={menuId}
                aria-label={triggerLabel}
                aria-expanded={effectiveOpen}
                aria-haspopup={history ? "dialog" : "menu"}
                title={triggerLabel}
                className="tpe-logo-wrapper tpe-ribbon-trigger"
                onClick={() => { if (!disabled) setAnimationNonce((n) => n + 1); }}
            >
                <TPEVectorLogo scale={0.9} showWordmark={false} motionConfig={logoMotionConfig} />
            </button>

            <div
                ref={menuRef}
                id={menuId}
                popover="auto"
                role={history ? "dialog" : "menu"}
                aria-label={history ? "Mode, history, and draft options" : "Mode and draft options"}
                data-anchor-pos="bottom-start"
                data-tab={resolvedTab}
                className="tpe-popover-surface tpe-flex-col tpe-ribbon-menu-tray"
                onToggle={(e) => {
                    const open = e.newState === "open";
                    setIsOpen(open);
                    if (open && activeTab === "history") history?.onOpenHistory?.();
                    if (!open) setConfirmReset(false);
                }}
            >
                {isOpen && (
                    <>
                        {history && (
                            <div role="tablist" aria-label="Studio menu sections" className="tpe-mode-cluster tpe-ribbon-tabs">
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={resolvedTab === "menu"}
                                    data-active={resolvedTab === "menu"}
                                    className="tpe-mode-btn tpe-ribbon-tab-btn"
                                    onClick={() => setActiveTab("menu")}
                                >
                                    MENU
                                </button>
                                <button
                                    type="button"
                                    role="tab"
                                    aria-selected={resolvedTab === "history"}
                                    data-active={resolvedTab === "history"}
                                    className="tpe-mode-btn tpe-ribbon-tab-btn tpe-tabular-nums"
                                    onClick={() => {
                                        history.onOpenHistory?.();
                                        setActiveTab("history");
                                    }}
                                >
                                    HISTORY ({editCount})
                                </button>
                            </div>
                        )}

                        {resolvedTab === "history" && history ? (
                            <div role="tabpanel" aria-label="Edit history" className="tpe-flex-col tpe-history-panel">
                                <div className="tpe-row-between tpe-history-toolbar">
                                    <span className="tpe-kicker" data-tone="accent">EDIT HISTORY</span>
                                    <div className="tpe-flex-row tpe-mode-cluster tpe-transport-history" role="group" aria-label="Step undo or redo">
                                        <button
                                            type="button"
                                            disabled={!history.canUndo}
                                            onClick={history.onUndo}
                                            className="tpe-mode-btn tpe-transport-hist-btn"
                                            title="Step Undo (Ctrl+Z)"
                                            aria-label="Step Undo"
                                        >
                                            ↶
                                        </button>
                                        <button
                                            type="button"
                                            disabled={!history.canRedo}
                                            onClick={history.onRedo}
                                            className="tpe-mode-btn tpe-transport-hist-btn"
                                            title="Step Redo (Ctrl+Shift+Z)"
                                            aria-label="Step Redo"
                                        >
                                            ↷
                                        </button>
                                    </div>
                                </div>

                                {history.items.length <= 1 ? (
                                    <div className="tpe-hint tpe-history-empty" data-italic="true">No edits recorded yet in this session.</div>
                                ) : (
                                    <div className="tpe-flex-col tpe-history-list">
                                        {[...history.items].reverse().map((item) => (
                                            <div
                                                key={item.id}
                                                className="tpe-flex-row tpe-history-row"
                                                data-current={item.isCurrent}
                                                data-future={item.isFuture}
                                            >
                                                <button
                                                    type="button"
                                                    disabled={item.isCurrent}
                                                    onClick={() => history.onJumpTo(item.index)}
                                                    className="tpe-history-jump"
                                                    title={item.isCurrent ? "Current state" : `Restore full timeline state to "${item.label}"`}
                                                >
                                                    <span className="tpe-history-label">{item.label}</span>
                                                    <span className="tpe-history-meta tpe-tabular-nums">
                                                        {item.isCurrent ? <span className="tpe-history-now">NOW</span> : formatHistoryTime(item.timestamp)}
                                                    </span>
                                                </button>
                                                {item.canRevertIndividual && (
                                                    <button
                                                        type="button"
                                                        onClick={() => history.onRevertItem(item.index)}
                                                        className="tpe-mode-btn tpe-history-undo-btn"
                                                        title={`Undo only "${item.label}" while keeping later edits`}
                                                    >
                                                        UNDO
                                                    </button>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <>
                                {STUDIO_MODES.map((opt) => {
                                    const active = mode === opt.id;
                                    const stroke = active ? "#000" : "currentColor";
                                    return (
                                        <button
                                            key={opt.id}
                                            type="button"
                                            role={history ? "button" : "menuitemradio"}
                                            aria-checked={history ? undefined : active}
                                            aria-pressed={history ? active : undefined}
                                            data-active={active}
                                            className="tpe-mode-btn tpe-ribbon-menu-option"
                                            title={opt.title}
                                            onClick={() => {
                                                menuRef.current?.hidePopover();
                                                if (opt.id !== mode) onModeChange(opt.id);
                                            }}
                                        >
                                            {opt.id === "carousel" ? <CarouselIcon width={12} height={12} stroke={stroke} /> : <VideoIcon width={12} height={12} stroke={stroke} />}
                                            <span>{opt.label}</span>
                                        </button>
                                    );
                                })}

                                <div role="separator" className="tpe-ribbon-sep" />
                                <div className="tpe-kicker tpe-glossary-header" data-tone="accent">TEXT FORMATTING</div>
                                {FX_GLOSSARY_ITEMS.map(([token, label, fx]) => (
                                    <div key={token} className="tpe-flex-row tpe-glossary-row">
                                        <code className="tpe-glossary-code">{token}</code>
                                        <span className="tpe-glossary-val" data-fx={fx}>{label}</span>
                                    </div>
                                ))}

                                {onReset && (
                                    <>
                                        <div role="separator" className="tpe-ribbon-sep" />
                                        <button
                                            type="button"
                                            role={history ? "button" : "menuitem"}
                                            className="tpe-mode-btn tpe-ribbon-menu-reset"
                                            data-confirm={confirmReset}
                                            onClick={handleReset}
                                            title={confirmReset ? `Click again to confirm resetting ${mode} draft` : `Reset ${mode} draft`}
                                        >
                                            {confirmReset ? `CONFIRM RESET ${modeLabel}?` : `RESET ${modeLabel} DRAFT`}
                                        </button>
                                    </>
                                )}
                            </>
                        )}
                    </>
                )}
            </div>
        </div>
    );
});
CommandRibbonMenu.displayName = "CommandRibbonMenu";
