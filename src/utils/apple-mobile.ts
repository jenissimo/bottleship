/**
 * Whether this is an iPhone or an iPad; every browser there is WebKit. An iPad presents itself as a
 * Macintosh, and only its touch points tell it from one: no Mac has a touchscreen. A worker does not
 * see them (WorkerNavigator lacks maxTouchPoints), so the page asks and tells its worker.
 */
export function isAppleMobile({ userAgent = "", maxTouchPoints = 0 }: { userAgent?: string; maxTouchPoints?: number }): boolean {
    if (/\b(iPhone|iPad|iPod)\b/.test(userAgent)) return true;
    return /\bMacintosh\b/.test(userAgent) && /AppleWebKit\//.test(userAgent) && maxTouchPoints > 1;
}
