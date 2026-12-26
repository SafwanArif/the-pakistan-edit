"use client";

import React, { useId, useRef, useState } from "react";
import type { VideoDraft } from "@/types/news";
import { handleTabKeyDown } from "../utils/domUtils";
import { getMasterChecklistItems, type MasterCheckItem, type MasterChecklistTab } from "../utils/checklistSelectors";
import { ChecklistRow } from "./ChecklistRow";
import { useNativePopover } from "./EditorialTools";

export { getMasterChecklistItems };

const TAB_META: { id: MasterChecklistTab; label: string }[] = [
    { id: "seo", label: "SMO / SEO" },
    { id: "rewards", label: "CREATOR REWARDS" },
    { id: "psychology", label: "PSYCHOLOGY" },
];

interface MasterChecklistBodyProps {
    draft: VideoDraft;
    items: MasterCheckItem[];
    popoverId: string;
    onChange: (draft: VideoDraft) => void;
}

const MasterChecklistBody: React.FC<MasterChecklistBodyProps> = ({ draft, items, popoverId, onChange }) => {
    const uid = useId();
    const [activeTab, setActiveTab] = useState<MasterChecklistTab>("seo");
    const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

    const byTab: Record<MasterChecklistTab, { items: MasterCheckItem[]; passed: number }> = {
        seo: { items: [], passed: 0 },
        rewards: { items: [], passed: 0 },
        psychology: { items: [], passed: 0 },
    };
    let totalPassed = 0;
    for (const item of items) {
        const bucket = byTab[item.category];
        bucket.items.push(item);
        if (item.passed) {
            bucket.passed++;
            totalPassed++;
        }
    }
    const tabItems = byTab[activeTab].items;

    const onTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
        handleTabKeyDown(e, idx, TAB_META.length, (nextIdx) => {
            const nextTab = TAB_META[nextIdx];
            if (!nextTab) return;
            setActiveTab(nextTab.id);
            tabRefs.current[nextIdx]?.focus();
        });
    };

    return (
        <>
            <div className="tpe-row-between tpe-checklist-header">
                <span className="tpe-kicker tpe-tabular-nums" data-tone="accent">
                    VIDEO STANDARDS ({totalPassed}/{items.length})
                </span>
                <button
                    type="button"
                    aria-label="Close Standards Checklist"
                    popoverTarget={popoverId}
                    popoverTargetAction="hide"
                    className="tpe-ghost-btn tpe-checklist-close"
                    title="Close Standards Checklist"
                >
                    ✕
                </button>
            </div>

            <div className="tpe-mode-cluster tpe-checklist-tabs" role="tablist" aria-label="Master Video Standards categories">
                {TAB_META.map((tab, idx) => {
                    const bucket = byTab[tab.id];
                    const selected = activeTab === tab.id;
                    return (
                        <button
                            key={tab.id}
                            ref={(el) => { tabRefs.current[idx] = el; }}
                            id={`${uid}-tab-${tab.id}`}
                            type="button"
                            role="tab"
                            aria-selected={selected}
                            aria-controls={`${uid}-panel-${tab.id}`}
                            tabIndex={selected ? 0 : -1}
                            onClick={() => setActiveTab(tab.id)}
                            onKeyDown={(e) => onTabKeyDown(e, idx)}
                            className="tpe-mode-btn tpe-checklist-tab tpe-tabular-nums"
                            data-active={selected}
                        >
                            {tab.label} ({bucket.passed}/{bucket.items.length})
                        </button>
                    );
                })}
            </div>

            <div
                id={`${uid}-panel-${activeTab}`}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-${activeTab}`}
                className="tpe-flex-col tpe-checklist-list"
            >
                {tabItems.map((item) => {
                    const fix = item.onFix;
                    return (
                        <ChecklistRow
                            key={item.id}
                            label={item.label}
                            detail={item.detail}
                            passed={item.passed}
                            tone={item.tone}
                            fixLabel={item.fixLabel}
                            onFix={fix ? () => onChange(fix(draft)) : undefined}
                        />
                    );
                })}
            </div>
        </>
    );
};

interface MasterChecklistControlProps {
    draft: VideoDraft;
    onChange: (draft: VideoDraft) => void;
    variant: "mobile" | "desktop";
}

export const MasterChecklistControl: React.FC<MasterChecklistControlProps> = ({ draft, onChange, variant }) => {
    const pop = useNativePopover();
    const items = getMasterChecklistItems(draft);
    const passed = items.filter((item) => item.passed).length;

    return (
        <div className="tpe-rel">
            <button
                type="button"
                popoverTarget={pop.popoverId}
                aria-expanded={pop.open}
                aria-haspopup="dialog"
                aria-label={`Video standards checklist: ${passed} of ${items.length} checks passed`}
                style={pop.triggerStyle}
                className="tpe-mode-btn tpe-checklist-trigger"
                data-variant={variant}
                data-active={pop.open || passed === items.length}
                title={`Video standards checklist (${passed}/${items.length})`}
            >
                <span aria-hidden="true" className="tpe-checklist-trigger-icon">📋</span>
                <span className="tpe-tabular-nums">{passed}/{items.length}</span>
            </button>
            <div
                id={pop.popoverId}
                popover="auto"
                role="dialog"
                aria-label="Video Standards Checklist"
                data-anchor-pos="bottom-start"
                style={pop.popoverStyle}
                className="tpe-popover-surface tpe-checklist-popover"
                onToggle={pop.onToggle}
            >
                {pop.open && <MasterChecklistBody draft={draft} items={items} popoverId={pop.popoverId} onChange={onChange} />}
            </div>
        </div>
    );
};
