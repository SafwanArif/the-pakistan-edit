import "react";

declare module "react" {
    interface DialogHTMLAttributes<T> extends HTMLAttributes<T> {
        /** HTML 2025/2026 top-layer light-dismiss policy for modal `<dialog>` elements. */
        closedby?: "any" | "closerequest" | "none";
    }
}
