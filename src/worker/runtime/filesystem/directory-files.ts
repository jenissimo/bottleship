/** What is in a folder on the player's disk, by path from there. No payload is read. */
export async function walkDirectory(directory: FileSystemDirectoryHandle): Promise<{ files: Map<string, File>; emptyDirs: string[] }> {
    const files = new Map<string, File>(), emptyDirs: string[] = [];
    const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
        let empty = true;
        for await (const [name, handle] of (dir as FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
            empty = false;
            if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle, `${prefix}${name}/`);
            else files.set(prefix + name, await (handle as FileSystemFileHandle).getFile());
        }
        if (empty && prefix) emptyDirs.push(prefix.slice(0, -1));
    };
    await walk(directory, "");
    return { files, emptyDirs };
}
