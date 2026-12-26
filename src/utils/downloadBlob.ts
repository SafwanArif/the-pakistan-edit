/** Triggers a browser file download for a Blob and revokes the temporary object URL after 10s. */
export const downloadBlob = (blob: Blob, filename: string): void => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
};
