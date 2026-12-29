/**
 * kernel32 drive/volume/DOS-device query handlers (GetLogicalDrives, GetDriveType,
 * GetDiskFreeSpace[Ex], QueryDosDevice, GetVolumeInformation). All values are
 * the emulator's stable fake volume geometry — no mutable state.
 */
import { ThunkImplementation } from '../../core/thunking/thunk-dispatcher';
import { Logger, LogCategory } from '../../core/logger';
import { System } from '../../core/system';
import { Mem } from '../../core/memory/mem-accessor';
import { encodeAnsi } from '../codepage-utils';
import { readStringA, readStringW, encodeUTF16LE, encodeFileApiString } from './file-io-strings';

const ERROR_PATH_NOT_FOUND = 3;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_INVALID_NAME = 123;
const ERROR_MORE_DATA = 234;

// Drive type constants
const DRIVE_UNKNOWN = 0;
const DRIVE_NO_ROOT_DIR = 1;
const DRIVE_REMOVABLE = 2;
const DRIVE_FIXED = 3;
const DRIVE_REMOTE = 4;
const DRIVE_CDROM = 5;
const DRIVE_RAMDISK = 6;

const FILE_CASE_SENSITIVE_SEARCH = 0x00000001;
const FILE_CASE_PRESERVED_NAMES = 0x00000002;
const FILE_UNICODE_ON_DISK = 0x00000004;
const FILE_SUPPORTS_LONG_NAMES = 0x00000040;
const FILE_READ_ONLY_VOLUME = 0x00080000;

const DOS_DEVICE_TARGETS: Record<string, string> = {
    AUX: "\\Device\\Serial0",
    CON: "\\Device\\ConDrv\\Console",
    NUL: "\\Device\\Null",
    PRN: "\\Device\\Parallel0",
    "C:": "\\Device\\HarddiskVolume1",
    "D:": "\\Device\\CdRom0",
};

const ENUMERATED_DOS_DEVICES = ["AUX", "CON", "NUL", "PRN", "C:", "D:"];

/** The serial number of the volume that a full path or a drive letter names. */
export function volumeSerialNumber(path: string): number {
    switch (path[0]?.toUpperCase()) {
        case "D": return 0x2D44_4344;
        case "A": case "B": return 0x0A0B_0001;
        default: return 0x4A62_6840;
    }
}

const FILE_NAME_OPENED = 0x8;
const VOLUME_NAME_GUID = 0x1;
const VOLUME_NAME_NT = 0x2;
const VOLUME_NAME_NONE = 0x4;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;

/** The volume-GUID root of a drive: a fixed, per-letter identity, stable across runs. */
function volumeGuidPath(drive: string): string {
    const letter = drive.toUpperCase().charCodeAt(0).toString(16).padStart(12, "0");
    return `\\\\?\\Volume{b0771e5b-0000-0000-0000-${letter}}\\`;
}

export const resolveDosDeviceTarget = (deviceName: string): string | null => {
    const trimmed = deviceName.trim();
    if (!trimmed) return null;
    const upper = trimmed.toUpperCase();
    if (DOS_DEVICE_TARGETS[upper]) return DOS_DEVICE_TARGETS[upper];
    if (/^[A-Z]:$/.test(upper)) {
        return `\\Device\\HarddiskVolume${upper.charCodeAt(0) - 64}`;
    }
    return null;
};

const writeAnsiDeviceList = (buffer: number, maxChars: number, text: string): number => {
    const required = text.length + 1;
    if (maxChars < required) {
        System.getInstance().scheduler.setLastError(ERROR_INSUFFICIENT_BUFFER);
        return required;
    }
    const data = encodeAnsi(text + "\0");
    if (Mem.writeBytes(buffer, data) !== data.length) {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    }
    System.getInstance().scheduler.setLastError(0);
    return text.length;
};

const writeWideDeviceList = (buffer: number, maxChars: number, text: string): number => {
    const required = text.length + 1;
    if (maxChars < required) {
        System.getInstance().scheduler.setLastError(ERROR_INSUFFICIENT_BUFFER);
        return required;
    }
    const bytes = encodeUTF16LE(text + "\0");
    if (Mem.writeBytes(buffer, bytes) !== bytes.length) {
        System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
        return 0;
    }
    System.getInstance().scheduler.setLastError(0);
    return text.length;
};

// The guest volume is the OPFS store, so its size is the origin's storage quota. One source for
// every free-space API: an installer that compares its payload size against a hardcoded 1 GiB
// does not render a smaller progress bar, it refuses to install.
const BYTES_PER_SECTOR = 512;
const SECTORS_PER_CLUSTER = 8;
const BYTES_PER_CLUSTER = BYTES_PER_SECTOR * SECTORS_PER_CLUSTER;

// Used until the first navigator.storage.estimate() resolves, and whenever it is unavailable.
// Large enough that no era-appropriate installer's minimum-space gate trips on it.
const FALLBACK_TOTAL_BYTES = 64 * 1024 * 1024 * 1024;
const FALLBACK_FREE_BYTES = 32 * 1024 * 1024 * 1024;

// GetDiskFreeSpace's outputs are cluster COUNTS in DWORDs; Windows itself clamps what it reports
// there to 2GB so that pre-OSR2 callers' `clusters * sectors * bytes` arithmetic cannot overflow.
const LEGACY_MAX_BYTES = 2 * 1024 * 1024 * 1024;

// @transient(host disk estimate, asked again on demand)
let volumeTotalBytes = FALLBACK_TOTAL_BYTES;
// @transient(host disk estimate, asked again on demand)
let volumeFreeBytes = FALLBACK_FREE_BYTES;
// @transient(host disk estimate, asked again on demand)
let volumeEstimateInFlight = false;
// @transient(host disk estimate, asked again on demand)
let volumeEstimateAt = 0;
const VOLUME_ESTIMATE_TTL_MS = 5000;

/**
 * Refresh the cached quota out of band. The free-space APIs are synchronous thunks, so they read
 * the cache and kick this off; a stale-by-seconds figure is the same thing a real volume gives
 * you (the number is out of date the moment it is returned).
 */
function refreshVolumeEstimate(): void {
    const now = Date.now();
    if (volumeEstimateInFlight || now - volumeEstimateAt < VOLUME_ESTIMATE_TTL_MS) return;
    volumeEstimateInFlight = true;
    volumeEstimateAt = now;
    Promise.resolve()
        .then(() => navigator.storage?.estimate?.())
        .then(est => {
            const quota = est?.quota ?? 0;
            const usage = est?.usage ?? 0;
            if (quota > 0) {
                volumeTotalBytes = quota;
                volumeFreeBytes = Math.max(0, quota - usage);
            }
        })
        .catch(() => { /* keep the previous figure */ })
        .finally(() => { volumeEstimateInFlight = false; });
}

function getVolumeBytes(): { total: number; free: number } {
    refreshVolumeEstimate();
    return { total: volumeTotalBytes, free: volumeFreeBytes };
}

export interface LegacyDiskGeometry {
    sectorsPerCluster: number;
    bytesPerSector: number;
    freeClusters: number;
    totalClusters: number;
}

/** The cluster-count view of the volume (2GB-clamped), shared by GetDiskFreeSpace and the CRT's _getdiskfree. */
export function legacyDiskGeometry(): LegacyDiskGeometry {
    const { total, free } = getVolumeBytes();
    return {
        sectorsPerCluster: SECTORS_PER_CLUSTER,
        bytesPerSector: BYTES_PER_SECTOR,
        freeClusters: Math.floor(Math.min(free, total, LEGACY_MAX_BYTES) / BYTES_PER_CLUSTER),
        totalClusters: Math.floor(Math.min(total, LEGACY_MAX_BYTES) / BYTES_PER_CLUSTER),
    };
}

const writeU64 = (view: DataView, addr: number, value: number): void => {
    if (!addr) return;
    view.setUint32(addr, value >>> 0, true);
    view.setUint32(addr + 4, Math.floor(value / 0x100000000) >>> 0, true);
};

export function registerFileIoVolumeExports(exports: Record<string, ThunkImplementation>): void {
    // Prime the quota at registration, not on the first guest call — an installer's very first
    // act is its space check, and serving that one the fallback would answer with a number we
    // know is wrong while every later call answers correctly.
    refreshVolumeEstimate();

    exports['GetLogicalDrives'] = (ctx, mem, args) => {
        // Return bitmask of available drives
        // Bit 0 = A:, Bit 1 = B:, Bit 2 = C:, Bit 3 = D:, etc.
        // We report C: and D: as available
        const drives = 0x0C; // C: (bit 2) + D: (bit 3)
        Logger.verbose(LogCategory.KERNEL32, `GetLogicalDrives() -> 0x${drives.toString(16)}`);
        return drives;
    };

    // GetLogicalDriveStringsA - returns MULTI_SZ list like "C:\\\0D:\\\0\0"
    exports['GetLogicalDriveStringsA'] = (ctx, mem, args) => {
        const nBufferLength = args[0] >>> 0; // chars
        const lpBuffer = args[1] >>> 0;

        const driveRoots = ['C:\\', 'D:\\'];
        const multiSz = `${driveRoots.join('\0')}\0\0`;
        const requiredChars = multiSz.length; // includes final double-NUL terminator
        const successChars = requiredChars - 1; // excludes final NUL per Win32 contract

        // Probe call: caller asks for required size only.
        if (nBufferLength === 0 || lpBuffer === 0) {
            return requiredChars;
        }

        if (nBufferLength < requiredChars) {
            System.getInstance().scheduler.setLastError(ERROR_MORE_DATA);
            Logger.verbose(
                LogCategory.KERNEL32,
                `GetLogicalDriveStringsA(buffer=${nBufferLength}) -> insufficient (required=${requiredChars})`
            );
            return requiredChars;
        }

        const data = encodeAnsi(multiSz);

        if (Mem.writeBytes(lpBuffer, data) !== data.length) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        System.getInstance().scheduler.setLastError(0);
        Logger.verbose(
            LogCategory.KERNEL32,
            `GetLogicalDriveStringsA(buffer=${nBufferLength}) -> "${driveRoots.join(', ')}" (${successChars} chars)`
        );
        return successChars;
    };

    exports['QueryDosDeviceA'] = (ctx, mem, args) => {
        const lpDeviceName = args[0] >>> 0;
        const lpTargetPath = args[1] >>> 0;
        const ucchMax = args[2] >>> 0;

        if (!lpTargetPath || ucchMax === 0) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        if (!lpDeviceName) {
            const multiSz = `${ENUMERATED_DOS_DEVICES.join("\0")}\0\0`;
            const requiredChars = multiSz.length;
            if (ucchMax < requiredChars) {
                System.getInstance().scheduler.setLastError(ERROR_INSUFFICIENT_BUFFER);
                return requiredChars;
            }
            const data = encodeAnsi(multiSz);
            Mem.writeBytes(lpTargetPath, data);
            System.getInstance().scheduler.setLastError(0);
            const result = requiredChars - 1;
            Logger.verbose(LogCategory.KERNEL32, `QueryDosDeviceA(NULL) -> ${result}`);
            return result;
        }

        const deviceName = readStringA(mem, lpDeviceName, 32);
        const target = resolveDosDeviceTarget(deviceName);
        if (!target) {
            System.getInstance().scheduler.setLastError(ERROR_FILE_NOT_FOUND);
            Logger.verbose(LogCategory.KERNEL32, `QueryDosDeviceA("${deviceName}") -> NOT FOUND`);
            return 0;
        }

        const result = writeAnsiDeviceList(lpTargetPath, ucchMax, target);
        Logger.verbose(LogCategory.KERNEL32, `QueryDosDeviceA("${deviceName}") -> "${target}" (${result})`);
        return result;
    };

    exports['QueryDosDeviceW'] = (ctx, mem, args) => {
        const lpDeviceName = args[0] >>> 0;
        const lpTargetPath = args[1] >>> 0;
        const ucchMax = args[2] >>> 0;

        if (!lpTargetPath || ucchMax === 0) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        if (!lpDeviceName) {
            const multiSz = `${ENUMERATED_DOS_DEVICES.join("\0")}\0\0`;
            const requiredChars = multiSz.length;
            if (ucchMax < requiredChars) {
                System.getInstance().scheduler.setLastError(ERROR_INSUFFICIENT_BUFFER);
                return requiredChars;
            }
            const data = encodeUTF16LE(multiSz);
            Mem.writeBytes(lpTargetPath, data);
            System.getInstance().scheduler.setLastError(0);
            const result = requiredChars - 1;
            Logger.verbose(LogCategory.KERNEL32, `QueryDosDeviceW(NULL) -> ${result}`);
            return result;
        }

        const deviceName = readStringW(mem, lpDeviceName, 32);
        const target = resolveDosDeviceTarget(deviceName);
        if (!target) {
            System.getInstance().scheduler.setLastError(ERROR_FILE_NOT_FOUND);
            Logger.verbose(LogCategory.KERNEL32, `QueryDosDeviceW("${deviceName}") -> NOT FOUND`);
            return 0;
        }

        const result = writeWideDeviceList(lpTargetPath, ucchMax, target);
        Logger.verbose(LogCategory.KERNEL32, `QueryDosDeviceW("${deviceName}") -> "${target}" (${result})`);
        return result;
    };

    exports['GetDriveTypeA'] = (ctx, mem, args) => {
        const lpRootPathName = args[0];
        const rootPath = lpRootPathName ? readStringA(mem, lpRootPathName) : '';

        let driveType = DRIVE_UNKNOWN;
        const pathUpper = rootPath.toUpperCase();

        if (pathUpper.startsWith('C:') || pathUpper === 'C' || pathUpper === '') {
            driveType = DRIVE_FIXED; // C: is the main hard drive
        } else if (pathUpper.startsWith('D:') || pathUpper === 'D') {
            driveType = DRIVE_CDROM; // D: is typically CD-ROM for old games
        } else if (pathUpper.startsWith('A:') || pathUpper.startsWith('B:')) {
            driveType = DRIVE_REMOVABLE; // Floppy drives
        } else {
            driveType = DRIVE_NO_ROOT_DIR; // Unknown drive
        }

        Logger.verbose(LogCategory.KERNEL32, `GetDriveTypeA("${rootPath}") -> ${driveType}`);
        return driveType;
    };

    exports['GetDriveTypeW'] = (ctx, mem, args) => {
        const lpRootPathName = args[0];
        const rootPath = lpRootPathName ? readStringW(mem, lpRootPathName) : '';

        let driveType = DRIVE_UNKNOWN;
        const pathUpper = rootPath.toUpperCase();

        if (pathUpper.startsWith('C:') || pathUpper === 'C' || pathUpper === '') {
            driveType = DRIVE_FIXED;
        } else if (pathUpper.startsWith('D:') || pathUpper === 'D') {
            driveType = DRIVE_CDROM;
        } else if (pathUpper.startsWith('A:') || pathUpper.startsWith('B:')) {
            driveType = DRIVE_REMOVABLE;
        } else {
            driveType = DRIVE_NO_ROOT_DIR;
        }

        Logger.verbose(LogCategory.KERNEL32, `GetDriveTypeW("${rootPath}") -> ${driveType}`);
        return driveType;
    };

    const getDiskFreeSpace = (mem: Uint8Array, args: number[], rootPath: string): number => {
        const lpSectorsPerCluster = args[1];
        const lpBytesPerSector = args[2];
        const lpNumberOfFreeClusters = args[3];
        const lpTotalNumberOfClusters = args[4];

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);

        const { sectorsPerCluster, bytesPerSector, freeClusters, totalClusters } = legacyDiskGeometry();

        if (lpSectorsPerCluster) view.setUint32(lpSectorsPerCluster, sectorsPerCluster, true);
        if (lpBytesPerSector) view.setUint32(lpBytesPerSector, bytesPerSector, true);
        if (lpNumberOfFreeClusters) view.setUint32(lpNumberOfFreeClusters, freeClusters, true);
        if (lpTotalNumberOfClusters) view.setUint32(lpTotalNumberOfClusters, totalClusters, true);

        Logger.verbose(LogCategory.KERNEL32, `GetDiskFreeSpace("${rootPath}") -> ${freeClusters}/${totalClusters} clusters`);
        return 1; // TRUE
    };

    exports['GetDiskFreeSpaceA'] = (ctx, mem, args) =>
        getDiskFreeSpace(mem, args, args[0] ? readStringA(mem, args[0]) : 'C:\\');

    exports['GetDiskFreeSpaceW'] = (ctx, mem, args) =>
        getDiskFreeSpace(mem, args, args[0] ? readStringW(mem, args[0]) : 'C:\\');

    exports['GetDiskFreeSpaceExA'] = (ctx, mem, args) => {
        const lpDirectoryName = args[0];
        const lpFreeBytesAvailable = args[1];
        const lpTotalNumberOfBytes = args[2];
        const lpTotalNumberOfFreeBytes = args[3];

        const rootPath = lpDirectoryName ? readStringA(mem, lpDirectoryName) : 'C:\\';
        Logger.verbose(LogCategory.KERNEL32, `GetDiskFreeSpaceExA("${rootPath}")`);

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const { total, free } = getVolumeBytes();
        writeU64(view, lpFreeBytesAvailable, free);
        writeU64(view, lpTotalNumberOfBytes, total);
        writeU64(view, lpTotalNumberOfFreeBytes, free);

        return 1; // TRUE
    };

    exports['GetDiskFreeSpaceExW'] = (ctx, mem, args) => {
        const lpDirectoryName = args[0];
        const lpFreeBytesAvailable = args[1];
        const lpTotalNumberOfBytes = args[2];
        const lpTotalNumberOfFreeBytes = args[3];

        const rootPath = lpDirectoryName ? readStringW(mem, lpDirectoryName) : 'C:\\';
        Logger.verbose(LogCategory.KERNEL32, `GetDiskFreeSpaceExW("${rootPath}")`);

        const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
        const { total, free } = getVolumeBytes();
        writeU64(view, lpFreeBytesAvailable, free);
        writeU64(view, lpTotalNumberOfBytes, total);
        writeU64(view, lpTotalNumberOfFreeBytes, free);

        return 1; // TRUE
    };

    // GetVolumeInformationA - get volume metadata for a root path
    exports['GetVolumeInformationA'] = (ctx, mem, args) => {
        const lpRootPathName = args[0] >>> 0;
        const lpVolumeNameBuffer = args[1] >>> 0;
        const nVolumeNameSize = args[2] >>> 0;
        const lpVolumeSerialNumber = args[3] >>> 0;
        const lpMaximumComponentLength = args[4] >>> 0;
        const lpFileSystemFlags = args[5] >>> 0;
        const lpFileSystemNameBuffer = args[6] >>> 0;
        const nFileSystemNameSize = args[7] >>> 0;

        const rootPathRaw = lpRootPathName ? readStringA(mem, lpRootPathName) : "C:\\";
        const rootPath = rootPathRaw.trim();

        // Compatibility: many legacy titles pass relative paths here (e.g. "d2sfx.mpq").
        // Windows expects a root path, but falling back to current drive improves behavior.
        const driveMatch = rootPath.match(/^([a-zA-Z])(?::(?:\\.*)?)?$/);
        const isLikelyRelativePath = rootPath.length > 0 && !rootPath.includes(":") && !rootPath.startsWith("\\");

        let driveLetter = "C";
        if (rootPath.length === 0) {
            driveLetter = "C";
        } else if (driveMatch) {
            driveLetter = driveMatch[1]!.toUpperCase();
        } else if (isLikelyRelativePath) {
            driveLetter = "C";
            Logger.verbose(LogCategory.KERNEL32, `GetVolumeInformationA: treating relative path "${rootPathRaw}" as current drive root C:\\`);
        } else {
            Logger.warn(LogCategory.KERNEL32, `GetVolumeInformationA: invalid root path "${rootPathRaw}"`);
            System.getInstance().scheduler.setLastError(ERROR_INVALID_NAME);
            return 0; // FALSE
        }

        let volumeName = "BOTTLESHIP";
        let fileSystemName = "FAT32";
        let maxComponentLength = 255;
        let fileSystemFlags = FILE_CASE_SENSITIVE_SEARCH | FILE_CASE_PRESERVED_NAMES | FILE_UNICODE_ON_DISK | FILE_SUPPORTS_LONG_NAMES;
        const volumeSerial = volumeSerialNumber(driveLetter);

        if (driveLetter === "D") {
            volumeName = System.getInstance().fileSystem.getCdVolumeLabel() ?? "BOTTLESHIP_CD";
            fileSystemName = "CDFS";
            maxComponentLength = 110;
            fileSystemFlags = FILE_CASE_PRESERVED_NAMES | FILE_UNICODE_ON_DISK | FILE_READ_ONLY_VOLUME;
        } else if (driveLetter === "A" || driveLetter === "B") {
            volumeName = "FLOPPY";
            fileSystemName = "FAT";
            maxComponentLength = 12;
            fileSystemFlags = FILE_CASE_PRESERVED_NAMES;
        } else if (driveLetter !== "C") {
            Logger.warn(LogCategory.KERNEL32, `GetVolumeInformationA: drive ${driveLetter}: not found`);
            System.getInstance().scheduler.setLastError(ERROR_PATH_NOT_FOUND);
            return 0; // FALSE
        }

        const writeCStringOut = (dest: number, cap: number, value: string): boolean => {
            if (!dest) return true;
            const encoded = encodeAnsi(value + "\0");
            if (cap === 0 || encoded.length > cap) {
                return false;
            }
            return Mem.writeBytes(dest, encoded) === encoded.length;
        };

        if (!writeCStringOut(lpVolumeNameBuffer, nVolumeNameSize, volumeName)) {
            System.getInstance().scheduler.setLastError(ERROR_MORE_DATA);
            return 0; // FALSE
        }
        if (!writeCStringOut(lpFileSystemNameBuffer, nFileSystemNameSize, fileSystemName)) {
            System.getInstance().scheduler.setLastError(ERROR_MORE_DATA);
            return 0; // FALSE
        }

        if (lpVolumeSerialNumber && !Mem.writeUint32(lpVolumeSerialNumber, volumeSerial >>> 0)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (lpMaximumComponentLength && !Mem.writeUint32(lpMaximumComponentLength, maxComponentLength >>> 0)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (lpFileSystemFlags && !Mem.writeUint32(lpFileSystemFlags, fileSystemFlags >>> 0)) {
            System.getInstance().scheduler.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }

        Logger.verbose(
            LogCategory.KERNEL32,
            `GetVolumeInformationA("${rootPath || "C:\\"}") -> volume="${volumeName}" fs="${fileSystemName}" serial=0x${volumeSerial.toString(16)}`
        );

        System.getInstance().scheduler.setLastError(0);
        return 1; // TRUE
    };

    // GetVolumeInformationW - wide version
    exports['GetVolumeInformationW'] = (ctx, mem, args) => {
        const lpRootPathName = args[0] >>> 0;
        const lpVolumeNameBuffer = args[1] >>> 0;
        const nVolumeNameSize = args[2] >>> 0;
        const lpVolumeSerialNumber = args[3] >>> 0;
        const lpMaximumComponentLength = args[4] >>> 0;
        const lpFileSystemFlags = args[5] >>> 0;
        const lpFileSystemNameBuffer = args[6] >>> 0;
        const nFileSystemNameSize = args[7] >>> 0;

        const rootPath = lpRootPathName ? readStringW(mem, lpRootPathName) : "C:\\";
        const driveMatch = rootPath.match(/^([a-zA-Z])(?::(?:\\.*)?)?$/);
        const driveLetter = driveMatch ? driveMatch[1]!.toUpperCase() : "C";

        let volumeName = "BOTTLESHIP";
        let fileSystemName = "FAT32";
        let maxComponentLength = 255;
        let fileSystemFlags = FILE_CASE_SENSITIVE_SEARCH | FILE_CASE_PRESERVED_NAMES | FILE_UNICODE_ON_DISK | FILE_SUPPORTS_LONG_NAMES;
        const volumeSerial = volumeSerialNumber(driveLetter);

        if (driveLetter === "D") {
            volumeName = System.getInstance().fileSystem.getCdVolumeLabel() ?? "BOTTLESHIP_CD";
            fileSystemName = "CDFS";
            maxComponentLength = 110;
            fileSystemFlags = FILE_CASE_PRESERVED_NAMES | FILE_UNICODE_ON_DISK | FILE_READ_ONLY_VOLUME;
        }

        const writeWideOut = (dest: number, capChars: number, value: string): boolean => {
            if (!dest || !capChars) return true;
            const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
            for (let i = 0; i < Math.min(value.length, capChars - 1); i++) {
                view.setUint16(dest + i * 2, value.charCodeAt(i), true);
            }
            view.setUint16(dest + Math.min(value.length, capChars - 1) * 2, 0, true);
            return true;
        };

        writeWideOut(lpVolumeNameBuffer, nVolumeNameSize, volumeName);
        writeWideOut(lpFileSystemNameBuffer, nFileSystemNameSize, fileSystemName);

        if (lpVolumeSerialNumber) Mem.writeUint32(lpVolumeSerialNumber, volumeSerial >>> 0);
        if (lpMaximumComponentLength) Mem.writeUint32(lpMaximumComponentLength, maxComponentLength >>> 0);
        if (lpFileSystemFlags) Mem.writeUint32(lpFileSystemFlags, fileSystemFlags >>> 0);

        Logger.verbose(LogCategory.KERNEL32, `GetVolumeInformationW("${rootPath}") -> volume="${volumeName}"`);
        System.getInstance().scheduler.setLastError(0);
        return 1; // TRUE
    };

    // DWORD GetFinalPathNameByHandle(HANDLE hFile, LPTSTR lpszFilePath, DWORD cchFilePath, DWORD dwFlags)
    // Returns the length written (no NUL), or the size needed INCLUDING the NUL when it does not fit.
    const finalPathName = (hFile: number, flags: number): string | null => {
        const sched = System.getInstance().scheduler;
        if (flags & ~(FILE_NAME_OPENED | VOLUME_NAME_GUID | VOLUME_NAME_NONE | VOLUME_NAME_NT)) {
            sched.setLastError(ERROR_INVALID_PARAMETER);
            return null;
        }
        const resources = System.getInstance().resourceProvider;
        const path: string | undefined = resources.getFileHandle(hFile)?.vfsHandle?.path ?? resources.getDirectoryHandle(hFile)?.path;
        if (!path || !/^[A-Za-z]:\\/.test(path)) {
            sched.setLastError(ERROR_INVALID_HANDLE);
            return null;
        }
        const drive = path.slice(0, 2).toUpperCase();
        const tail = path.slice(2).replace(/(.)\\+$/, '$1'); // the path below the drive root
        switch (flags & ~FILE_NAME_OPENED) {
            case VOLUME_NAME_NONE: return tail;
            case VOLUME_NAME_NT: return `${resolveDosDeviceTarget(drive)}${tail}`;
            case VOLUME_NAME_GUID: return `${volumeGuidPath(drive)}${tail.slice(1)}`;
            default: return `\\\\?\\${drive}${tail}`;
        }
    };

    const finishFinalPath = (path: string, length: number, cch: number, write: () => boolean): number => {
        const sched = System.getInstance().scheduler;
        if (length >= cch) {
            sched.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            return length + 1;
        }
        if (!write()) {
            sched.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        Logger.verbose(LogCategory.KERNEL32, `GetFinalPathNameByHandle -> "${path}"`);
        return length;
    };

    exports['GetFinalPathNameByHandleW'] = (_ctx, _mem, args) => {
        const path = finalPathName(args[0] >>> 0, args[3] >>> 0);
        if (path === null) return 0;
        const bytes = encodeUTF16LE(path);
        return finishFinalPath(path, path.length, args[2] >>> 0,
            () => Mem.writeBytes(args[1] >>> 0, bytes) === bytes.length);
    };

    exports['GetFinalPathNameByHandleA'] = (_ctx, _mem, args) => {
        const path = finalPathName(args[0] >>> 0, args[3] >>> 0);
        if (path === null) return 0;
        const bytes = encodeFileApiString(path + '\0');
        return finishFinalPath(path, bytes.length - 1, args[2] >>> 0,
            () => Mem.writeBytes(args[1] >>> 0, bytes) === bytes.length);
    };
}
