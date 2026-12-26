// A passive note over the game: it takes no input focus, stops nothing, and retires itself.

import React, { useEffect } from "react";
import s from "./HostHint.module.css";

export interface HostHintProps {
    title: string;
    body: string;
    /** "warning" for something wrong with this session, "info" for something it can do. */
    tone: "warning" | "info";
    autoDismissMs: number;
    onDismiss: () => void;
    /** The buttons. */
    children: React.ReactNode;
}

export const HostHint: React.FC<HostHintProps> = ({ title, body, tone, autoDismissMs, onDismiss, children }) => {
    useEffect(() => {
        const t = window.setTimeout(onDismiss, autoDismissMs);
        return () => window.clearTimeout(t);
    }, [onDismiss, autoDismissMs]);

    return (
        <div className={s["hint"]} data-tone={tone} role="status" data-touch-reserved="" onPointerDown={(e) => e.stopPropagation()}>
            <div className={s["hint__title"]}>{title}</div>
            <p className={s["hint__body"]}>{body}</p>
            <div className={s["hint__actions"]}>{children}</div>
        </div>
    );
};
