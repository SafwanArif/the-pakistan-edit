"use client";

import React, { useEffect } from "react";

interface AmbientBlurStackProps {
    direction: 'top' | 'bottom';
    translateY: number;
    visible?: boolean;
    liveMode?: boolean;
    wrapperRef?: React.RefObject<HTMLDivElement | null>;
    farRef: React.RefObject<HTMLCanvasElement | null>;
    midRef: React.RefObject<HTMLCanvasElement | null>;
    nearRef: React.RefObject<HTMLCanvasElement | null>;
}

const WRAPPER_BASE_STYLE: React.CSSProperties = {
    position: 'absolute',
    inset: 0,
    width: '100%',
    height: '100%',
    backgroundColor: '#000000',
    overflow: 'hidden',
    pointerEvents: 'none',
    zIndex: 1,
    contain: 'strict',
};

const createDirectionStyles = (isTop: boolean) => {
    const fadeDir = isTop ? 'to top' : 'to bottom';
    const edgeKey = isTop ? 'bottom' : 'top';
    const layerBase: React.CSSProperties = {
        position: 'absolute',
        left: 0,
        width: '100%',
        display: 'block',
        transformOrigin: isTop ? 'bottom center' : 'top center',
    };
    // Half-size box + half blur radius + 2x GPU scale = identical Gaussian sigma at ~8x lower fragment cost
    const halfBoxBase: React.CSSProperties = {
        ...layerBase,
        left: '25%',
        width: '50%',
    };
    const midMask = `linear-gradient(${fadeDir}, black 25%, transparent 100%)`;
    const nearMask = `linear-gradient(${fadeDir}, black 0px, rgba(0,0,0,0.68) 18%, rgba(0,0,0,0.24) 48%, transparent 90%)`;
    return {
        far: { ...halfBoxBase, [edgeKey]: '-64px', height: '190px', filter: 'blur(36px) saturate(1.55) brightness(0.55)', transform: 'scale(2.36)' } satisfies React.CSSProperties,
        mid: { ...halfBoxBase, [edgeKey]: '-24px', height: '140px', filter: 'blur(12px) saturate(1.3) brightness(0.75)', transform: 'scale(2.12)', maskImage: midMask, WebkitMaskImage: midMask } satisfies React.CSSProperties,
        near: { ...layerBase, [edgeKey]: 0, height: '180px', filter: 'blur(3px)', maskImage: nearMask, WebkitMaskImage: nearMask } satisfies React.CSSProperties,
        scrim: { position: 'absolute', inset: 0, background: `linear-gradient(${fadeDir}, transparent 0px, rgba(0,0,0,0.52) 210px, #000000 360px, #000000 100%)` } satisfies React.CSSProperties,
    };
};

const DIRECTION_STYLES = {
    top: createDirectionStyles(true),
    bottom: createDirectionStyles(false),
} as const;

/**
 * 3-tier mirrored ambient colour spill (far 72px, mid 24px, near 3px soft feather) at zIndex 1 behind `<video>`.
 * Each canvas is 384×180 (69,120 px > Chromium's 65,792 px GPU-acceleration threshold) so drawImage stays 100% in VRAM.
 */
export const AmbientBlurStack: React.FC<AmbientBlurStackProps> = React.memo(({
    direction,
    translateY,
    visible = true,
    liveMode = false,
    wrapperRef,
    farRef,
    midRef,
    nearRef,
}) => {
    const dirStyles = DIRECTION_STYLES[direction];
    const safeTranslateY = Number.isFinite(translateY) ? translateY : 0;

    useEffect(() => {
        const els = [farRef.current, midRef.current, nearRef.current];
        return () => {
            for (const c of els) {
                if (c && !c.isConnected) {
                    c.width = 0;
                    c.height = 0;
                }
            }
        };
    }, [farRef, midRef, nearRef]);

    return (
        <div
            ref={wrapperRef}
            aria-hidden="true"
            style={liveMode ? WRAPPER_BASE_STYLE : {
                ...WRAPPER_BASE_STYLE,
                transform: `translate3d(0, ${safeTranslateY}px, 0)`,
                visibility: visible ? 'visible' : 'hidden',
                contentVisibility: visible ? 'visible' : 'hidden',
            }}
        >
            <canvas ref={farRef} width={384} height={180} style={dirStyles.far} />
            <canvas ref={midRef} width={384} height={180} style={dirStyles.mid} />
            <canvas ref={nearRef} width={384} height={180} style={dirStyles.near} />
            <div style={dirStyles.scrim} />
        </div>
    );
});
AmbientBlurStack.displayName = "AmbientBlurStack";
