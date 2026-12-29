// thunk-errors.ts
// Typed error classes for thunk system

// Windows API error codes
export const ERROR_SUCCESS = 0;
export const ERROR_INVALID_PARAMETER = 87;
export const ERROR_NOT_SUPPORTED = 50;
export const ERROR_INVALID_FUNCTION = 1;
export const ERROR_FILE_NOT_FOUND = 2;
export const ERROR_ACCESS_DENIED = 5;
export const ERROR_INVALID_HANDLE = 6;
export const ERROR_NOT_ENOUGH_MEMORY = 8;
export const ERROR_INSUFFICIENT_BUFFER = 122;
export const ERROR_ALREADY_EXISTS = 183;
export const ERROR_FILENAME_EXCED_RANGE = 206;
export const ERROR_MORE_DATA = 234;
export const ERROR_NOT_OWNER = 288;
export const ERROR_TOO_MANY_POSTS = 298;
export const ERROR_NOACCESS = 998;
export const ERROR_NOT_FOUND = 1168;
export const ERROR_INVALID_WINDOW_HANDLE = 1400;
export const ERROR_CANNOT_FIND_WND_CLASS = 1407;
export const ERROR_CLASS_ALREADY_EXISTS = 1410;
export const ERROR_CLASS_DOES_NOT_EXIST = 1411;
export const ERROR_CLASS_HAS_WINDOWS = 1412;
export const ERROR_INVALID_INDEX = 1413;
export const ERROR_CLIPBOARD_NOT_OPEN = 1418;
export const ERROR_CONTROL_ID_NOT_FOUND = 1421;
export const ERROR_INVALID_THREAD_ID = 1444;
export const ERROR_NO_SYSTEM_RESOURCES = 1450;
export const ERROR_TIMEOUT = 1460;

/**
 * Base error class for thunk system errors
 */
export class ThunkError extends Error {
    constructor(
        message: string,
        public readonly errorCode: number = ERROR_INVALID_PARAMETER,
        public readonly dllName?: string,
        public readonly functionName?: string
    ) {
        super(message);
        this.name = 'ThunkError';
    }
}

/**
 * Error for callback invocation failures
 */
export class CallbackError extends Error {
    constructor(
        message: string,
        public readonly callbackAddress?: number,
        public readonly errorCode: number = ERROR_INVALID_PARAMETER
    ) {
        super(message);
        this.name = 'CallbackError';
    }
}

/**
 * Error for missing or invalid thunk implementation
 */
export class ThunkNotImplementedError extends ThunkError {
    constructor(dllName: string, functionName: string) {
        super(
            `Thunk not implemented: ${dllName}:${functionName}`,
            ERROR_NOT_SUPPORTED,
            dllName,
            functionName
        );
        this.name = 'ThunkNotImplementedError';
    }
}

/**
 * Error for invalid stack operations
 */
export class StackError extends ThunkError {
    constructor(message: string, public readonly esp?: number) {
        super(message, ERROR_INVALID_PARAMETER);
        this.name = 'StackError';
    }
}

/**
 * Error for memory access violations
 */
export class MemoryAccessError extends ThunkError {
    constructor(message: string, public readonly address?: number) {
        super(message, ERROR_INVALID_PARAMETER);
        this.name = 'MemoryAccessError';
    }
}
