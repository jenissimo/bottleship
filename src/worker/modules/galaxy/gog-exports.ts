/**
 * Mangled export names of the GOG Galaxy SDK. A leaf module: the API descriptors are built
 * from it while the SDK's implementation (gog-sdk.ts) may still be loading.
 */

/** Mangled names as the SDK's import library spells them (MSVC, 32-bit). */
export const GOG_GALAXY_EXPORTS = {
    createInstance: '?CreateInstance@GalaxyFactory@api@galaxy@@SAPAVIGalaxy@23@XZ',
    getInstance: '?GetInstance@GalaxyFactory@api@galaxy@@SAPAVIGalaxy@23@XZ',
    getErrorManager: '?GetErrorManager@GalaxyFactory@api@galaxy@@SAPAVIErrorManager@23@XZ',
    resetInstance: '?ResetInstance@GalaxyFactory@api@galaxy@@SAXXZ',
} as const;

/**
 * The later generation's free-function facade. `YA` — __cdecl, so the CALLER cleans up
 * and our stubs pop nothing; `Init` is the only one with an argument.
 */
export const GOG_GALAXY_API_EXPORTS = {
    init: '?Init@api@galaxy@@YAXABUInitOptions@12@@Z',
    shutdown: '?Shutdown@api@galaxy@@YAXXZ',
    processData: '?ProcessData@api@galaxy@@YAXXZ',
    user: '?User@api@galaxy@@YAPAVIUser@12@XZ',
    apps: '?Apps@api@galaxy@@YAPAVIApps@12@XZ',
    stats: '?Stats@api@galaxy@@YAPAVIStats@12@XZ',
    utils: '?Utils@api@galaxy@@YAPAVIUtils@12@XZ',
    friends: '?Friends@api@galaxy@@YAPAVIFriends@12@XZ',
    listenerRegistrar: '?ListenerRegistrar@api@galaxy@@YAPAVIListenerRegistrar@12@XZ',
    getError: '?GetError@api@galaxy@@YAPBVIError@12@XZ',
} as const;
