/**
 * Side-by-side assemblies: which file a DLL name stands for when a manifest names the
 * assembly it belongs to.
 *
 * An image whose manifest depends on, say, Microsoft.VC80.CRT gets msvcr80.dll from the
 * assembly's own folder, BEFORE the DLL search order is looked at. The runtimes insist on
 * it: msvcr80/msvcr90 compare their own path on attach and stop the process with R6034 when
 * they were loaded from System32 or from a folder without the assembly's manifest.
 *
 * Windows keeps one activation context per image. A process here holds one module per DLL
 * name, so the contexts are merged into one table and the first image to name an assembly
 * decides — the EXE, whose context is also the default for images without a manifest.
 */

import { findResourceInPE, getFirstResourceId } from '../modules/kernel32/resource';
import { asBufferSource } from '../../dom-buffer';
import { Logger, LogCategory } from './logger';
import type { VirtualFileSystem } from '../runtime/filesystem/vfs';

const RT_MANIFEST = 24;
const CREATEPROCESS_MANIFEST_RESOURCE_ID = 1;
const ISOLATIONAWARE_MANIFEST_RESOURCE_ID = 2;
const OPEN_EXISTING = 3, CREATE_ALWAYS = 2;
const WINSXS_DIR = 'C:\\WINDOWS\\WinSxS';

export interface AssemblyIdentity {
    name: string;
    version: string;
    publicKeyToken: string;
    processorArchitecture: string;
    type: string;
}

function parseIdentityAttributes(attrs: string): AssemblyIdentity {
    const read = (key: string): string => {
        const m = attrs.match(new RegExp(`${key}\\s*=\\s*"([^"]*)"`, 'i'));
        return m?.[1] ?? '';
    };
    return {
        name: read('name'),
        version: read('version'),
        publicKeyToken: read('publicKeyToken'),
        processorArchitecture: read('processorArchitecture'),
        type: read('type'),
    };
}

export function parseManifestDependencies(xml: string): AssemblyIdentity[] {
    const deps: AssemblyIdentity[] = [];
    const depRe = /<dependentAssembly>[\s\S]*?<\/dependentAssembly>/gi;
    let block: RegExpExecArray | null;
    while ((block = depRe.exec(xml)) !== null) {
        const idMatch = block[0].match(/<assemblyIdentity\s+([^>/]+)\/?>/i);
        if (!idMatch) continue;
        const asm = parseIdentityAttributes(idMatch[1]!);
        if (asm.name) deps.push(asm);
    }
    return deps;
}

/** The manifest embedded in a MAPPED image, or null. */
export function readManifestFromModule(mem: Uint8Array, moduleBase: number, resourceId?: number): string | null {
    const tryIds: number[] = [];
    if (resourceId !== undefined) tryIds.push(resourceId);
    for (const id of [CREATEPROCESS_MANIFEST_RESOURCE_ID, ISOLATIONAWARE_MANIFEST_RESOURCE_ID]) {
        if (!tryIds.includes(id)) tryIds.push(id);
    }
    const first = getFirstResourceId(mem, moduleBase, RT_MANIFEST);
    if (first !== null && !tryIds.includes(first)) tryIds.push(first);

    for (const id of tryIds) {
        const entry = findResourceInPE(mem, moduleBase, RT_MANIFEST, id);
        if (!entry) continue;
        const start = entry.moduleBase + entry.dataRVA;
        const text = new TextDecoder('utf-8').decode(asBufferSource(mem.subarray(start, start + entry.size)))
            .replace(/^\uFEFF/, '').trim();
        if (text.length > 0) return text;
    }
    return null;
}

/** `Game.exe.manifest` beside an image that embeds none. */
export async function readManifestBeside(
    vfs: Pick<VirtualFileSystem, 'open' | 'getFileSize' | 'read'>,
    imagePath: string,
): Promise<string | undefined> {
    return readText(vfs, `${imagePath}.manifest`.replace(/\\/g, '/'));
}

async function readText(
    vfs: Pick<VirtualFileSystem, 'open' | 'getFileSize' | 'read'>,
    path: string,
): Promise<string | undefined> {
    const handle = await vfs.open(path, 0x80000000, 3);
    if (!handle) return undefined;
    const size = vfs.getFileSize(path);
    const bytes = size > 0 ? await vfs.read(handle, size) : null;
    if (!bytes || bytes.length === 0) return undefined;
    return new TextDecoder('utf-8').decode(asBufferSource(bytes)).replace(/^\uFEFF/, '');
}

function versionParts(version: string): number[] {
    const parts = version.split('.').map((p) => parseInt(p, 10) || 0);
    while (parts.length < 4) parts.push(0);
    return parts;
}

function compareVersions(a: string, b: string): number {
    const x = versionParts(a), y = versionParts(b);
    for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return 0;
}

export class SideBySideAssemblies {
    /** DLL file name (lower case) → path inside its assembly's folder. */
    private readonly files = new Map<string, string>();
    private readonly assemblies = new Set<string>();
    /** Assembly name (lower case) → its WinSxS folder; private assemblies are not in here. */
    private readonly installedDirs = new Map<string, string>();
    private installed: Array<{ path: string; identity: string; version: string }> | null = null;

    reset(): void {
        this.files.clear();
        this.assemblies.clear();
        this.installedDirs.clear();
        this.installed = null;
    }

    /** The assembly's file for a DLL name with extension, or null when no manifest claims it. */
    find(dllFileName: string): string | null {
        return this.files.get(dllFileName.toLowerCase()) ?? null;
    }

    /** Bind the assemblies one image's manifest depends on, as far as the bundle ships them. */
    add(manifestXml: string, imageDir: string, vfs: Pick<VirtualFileSystem, 'listDirectory' | 'statEntry'>): void {
        for (const asm of parseManifestDependencies(manifestXml)) {
            const name = asm.name.toLowerCase();
            if (this.assemblies.has(name)) continue;
            const installed = this.findInstalled(asm, vfs);
            const dir = installed ?? this.findPrivate(asm, imageDir, vfs);
            if (!dir) continue;
            this.assemblies.add(name);
            if (installed) this.installedDirs.set(name, installed);
            for (const entry of vfs.listDirectory(dir)) {
                if (entry.kind === 'file' && /\.dll$/i.test(entry.name)) this.files.set(entry.name.toLowerCase(), entry.path);
            }
            Logger.log(LogCategory.SYSTEM, `[SxS] ${asm.name} ${asm.version} -> ${dir}`);
        }
    }

    /**
     * Install the Visual C++ runtimes that a manifest names and that lie loose beside the image.
     * A game's setup runs Microsoft's redistributable, which puts them into WinSxS; a bundle
     * made from the game's folder has only the loose copy, and that one stops with R6034.
     */
    async installLooseRuntimes(
        manifestXml: string,
        imageDir: string,
        vfs: Pick<VirtualFileSystem, 'listDirectory' | 'statEntry' | 'open' | 'getFileSize' | 'read' | 'write' | 'ensureDirTreeSync'>,
    ): Promise<void> {
        const base = imageDir.endsWith('\\') ? imageDir : `${imageDir}\\`;
        for (const asm of parseManifestDependencies(manifestXml)) {
            const release = /^microsoft\.vc(80|90)\.crt$/i.exec(asm.name)?.[1];
            if (!release || !asm.version || this.assemblies.has(asm.name.toLowerCase())) continue;
            // With its manifest beside it the loose copy is a private assembly and content where it is.
            if (vfs.statEntry(`${base}${asm.name}.manifest`)?.kind === 'file') continue;
            if (this.findInstalled(asm, vfs) || this.findPrivate(asm, imageDir, vfs)) continue;
            const loose = ['msvcr', 'msvcp', 'msvcm']
                .map((name) => `${name}${release}.dll`)
                .filter((name) => vfs.statEntry(`${base}${name}`)?.kind === 'file');
            if (!loose.includes(`msvcr${release}.dll`)) continue;
            const identity = `${asm.processorArchitecture || 'x86'}_${asm.name}_${asm.publicKeyToken}_${asm.version}`;
            const dir = `${WINSXS_DIR}\\${identity}_x-ww_0`;
            vfs.ensureDirTreeSync(dir);
            for (const name of loose) {
                const from = await vfs.open(`${base}${name}`, 0x80000000, OPEN_EXISTING);
                const to = from && await vfs.open(`${dir}\\${name}`, 0x40000000, CREATE_ALWAYS);
                if (from && to) await vfs.write(to, await vfs.read(from, vfs.getFileSize(`${base}${name}`)));
            }
            this.installed = null;
            Logger.log(LogCategory.SYSTEM, `[SxS] installed ${loose.join(', ')} from ${base} as ${dir}`);
        }
    }

    /**
     * The DLLs an installed assembly's own manifest lists, in its order. An activation context
     * redirects every one of them, not only those the image imports.
     */
    async installedFiles(
        asm: AssemblyIdentity,
        vfs: Pick<VirtualFileSystem, 'listDirectory' | 'open' | 'getFileSize' | 'read'>,
    ): Promise<Array<{ name: string; path: string }>> {
        const dir = this.installedDirs.get(asm.name.toLowerCase());
        if (!dir) return [];
        const version = dir.slice(dir.lastIndexOf('\\') + 1).toLowerCase().split('_').slice(0, -2).join('_');
        const files = vfs.listDirectory(dir).filter((entry) => entry.kind === 'file');
        const manifests = [
            ...files.filter((entry) => /\.manifest$/i.test(entry.name)),
            ...vfs.listDirectory(`${WINSXS_DIR}\\Manifests`).filter((entry) => entry.kind === 'file'
                && entry.name.toLowerCase().startsWith(`${version}_`) && /\.manifest$/i.test(entry.name)),
        ];
        for (const manifest of manifests) {
            const xml = await readText(vfs, manifest.path);
            if (!xml) continue;
            const listed = [...xml.matchAll(/<file\s+[^>]*?\bname\s*=\s*["']([^"'<>\\/:]+\.dll)["']/gi)].map((m) => m[1]!.toLowerCase());
            const found = listed.flatMap((name) => {
                const file = files.find((entry) => entry.name.toLowerCase() === name);
                return file ? [{ name, path: file.path }] : [];
            });
            if (found.length > 0) return found;
        }
        return [];
    }

    /**
     * WinSxS names a folder `arch_name_token_version_culture_hash`. The publisher policy that
     * ships with every runtime update sends an older version of the same major.minor to the
     * newest one installed.
     */
    private findInstalled(asm: AssemblyIdentity, vfs: Pick<VirtualFileSystem, 'listDirectory'>): string | null {
        this.installed ??= vfs.listDirectory(WINSXS_DIR).flatMap((entry) => {
            const m = entry.kind === 'dir' ? /^(.+)_(\d+\.\d+\.\d+\.\d+)_[^_]+_[^_]+$/.exec(entry.name) : null;
            return m ? [{ path: entry.path, identity: m[1]!.toLowerCase(), version: m[2]! }] : [];
        });
        const identity = `${asm.processorArchitecture || 'x86'}_${asm.name}_${asm.publicKeyToken}`.toLowerCase();
        const wanted = versionParts(asm.version);
        let best: { path: string; version: string } | null = null;
        for (const candidate of this.installed) {
            if (candidate.identity !== identity || compareVersions(candidate.version, asm.version) < 0) continue;
            const [major, minor] = versionParts(candidate.version);
            if (major !== wanted[0] || minor !== wanted[1]) continue;
            if (!best || compareVersions(candidate.version, best.version) > 0) best = candidate;
        }
        return best?.path ?? null;
    }

    /** A private assembly: a folder with the assembly's name beside the image, manifest inside. */
    private findPrivate(asm: AssemblyIdentity, imageDir: string, vfs: Pick<VirtualFileSystem, 'statEntry'>): string | null {
        const dir = `${imageDir}${imageDir.endsWith('\\') ? '' : '\\'}${asm.name}`;
        return vfs.statEntry(`${dir}\\${asm.name}.manifest`)?.kind === 'file' ? dir : null;
    }
}
