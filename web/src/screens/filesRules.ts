
export function selectionAfterQuery<T>(selected: Set<T>, previousQuery: string, nextQuery: string): Set<T> {
  if (previousQuery === nextQuery) return selected;
  return new Set();
}

export type BatchKind = "trash" | "delete" | "restore";

export function batchToast(succeeded: number, failed: number, kind: BatchKind): string | null {
  if (succeeded <= 0) return null;
  const total = succeeded + failed;
  if (failed > 0) {
    if (kind === "trash") return `${succeeded} of ${total} moved to Trash`;
    if (kind === "delete") return `Deleted ${succeeded} of ${total}`;
    return `Restored ${succeeded} of ${total}`;
  }
  if (kind === "delete") return "Deleted";
  if (kind === "trash") return succeeded === 1 ? "Moved to Trash" : `${succeeded} items moved to Trash`;
  return succeeded === 1 ? "Restored" : `${succeeded} items restored`;
}

export function offersDownload(items: readonly { directory: boolean }[]): boolean {
  return items.length > 0;
}

export function actionsForItems<T extends { id: string }>(
  actions: readonly T[],
  items: readonly { directory: boolean }[],
): T[] {
  if (offersDownload(items)) return [...actions];
  return actions.filter((a) => a.id !== "download" && a.id !== "download-zip");
}

const NICE: Record<string, string> = {
  "[already-exists]": "Something with that name is already there",
  "[destination-already-exists]": "Something with that name is already there",
  "[does-not-exist]": "That item no longer exists",
  "[subdir-of-self]": "A folder can’t go inside itself",
  "[operation-not-allowed]": "That isn’t allowed here",
  "[permission]": "You don’t have permission to change that folder",
  "[read-only]": "That folder is read-only",
  "[no-space]": "There isn’t enough free space",
  "[invalid-name]": "That name isn’t allowed",
  "[hidden-name]": "Names starting with a dot are hidden",
  "[cannot-trash]": "That can’t be moved to Trash",
  "[cannot-move]": "That can’t be moved",
  "[drive-root]": "A drive itself can’t be moved, renamed or put in Trash. Unmount it in Storage instead: open this server in Machines, then Storage",
  "[cannot-rename]": "That can’t be renamed",
  "[cannot-create-here]": "Make it inside a drive. To add a drive, mount it in Storage: open this server in Machines, then Storage",
  "[not-in-trash]": "That isn’t in Trash",
  "[only-from-trash]": "Only items in Trash can be deleted",
  "[outside-home]": "That isn’t inside Home",
  "[not-a-directory]": "That isn’t a folder",
  "[is-a-directory]": "That’s a folder, not a file",
};

export function nice(msg: string): string {
  const notDir = /^\[not-a-directory:(.*)\]$/.exec(msg);
  if (notDir) return `${notDir[1]} is a file, not a folder`;
  if (NICE[msg]) return NICE[msg];
  const code = /^\[([\w-]+)\]$/.exec(msg);
  return code ? code[1].replace(/-/g, " ") : msg;
}

export const PHONE_FILES_PATH_KEY = "omarchy-server:files-path";
export const FILES_LIST_PAGE = 1000;

export function filesPathStorageKey(windowId?: string | null): string {
  return windowId ? `${PHONE_FILES_PATH_KEY}:${windowId}` : PHONE_FILES_PATH_KEY;
}

export function readStoredFilesPath(
  windowId: string | undefined,
  initialPath: string | null | undefined,
  read: (key: string) => string | null,
): string | null {
  if (windowId) {
    const saved = read(filesPathStorageKey(windowId));
    if (saved !== null) return saved.length ? saved : null;
    return initialPath || null;
  }
  return initialPath || read(PHONE_FILES_PATH_KEY) || null;
}

export function filesPathToStore(windowId: string | undefined, path: string | null): { key: string; value: string | null } {
  if (windowId) return { key: filesPathStorageKey(windowId), value: path ?? "" };
  return { key: PHONE_FILES_PATH_KEY, value: path };
}

export function filesListMoreLeft(total: number | undefined, shown: number): number {
  if (typeof total !== "number" || !Number.isFinite(total)) return 0;
  return Math.max(0, total - shown);
}

export type FileSearchPage<T> = { files: T[]; truncated: boolean };

export function asFileSearch<T>(data: T[] | { files?: T[]; truncated?: boolean } | null | undefined): FileSearchPage<T> {
  if (Array.isArray(data)) return { files: data, truncated: false };
  if (data && Array.isArray(data.files)) return { files: data.files, truncated: data.truncated === true };
  return { files: [], truncated: false };
}

export function searchMatchNote(count: number, truncated: boolean): string | null {
  if (!truncated) return null;
  return `Showing the first ${count.toLocaleString()} matches`;
}

export function showFileTransferList(where: {pinned?: boolean; scope?: unknown} = {}): boolean {
  return !where.pinned && where.scope == null;
}

export type PasteDest = {kind: "here"} | {kind: "server"; folder: string} | {kind: "computer"; id: string; folder: string} | {kind: "container"; hostId: string; name: string; folder: string};

export function pasteTransfer(
  clip: {id: string; name: string},
  dest: PasteDest,
  here: {computer: {id: string; rel: string} | null; container?: {hostId: string; name: string; path: string} | null; folder: string | null; label: string},
): {name: string; dest: {folder: string; computer?: string; container?: string; containerName?: string}; clips: [{id: string; name: string}]} | null {
  const clipName = clip.name.trim();
  if (!clip.id || !clipName) return null;
  let target: {folder: string; computer?: string; container?: string; containerName?: string} | null = null;
  let place = here.label;
  const leaf = (folder: string) => folder.split("/").filter(Boolean).pop() || here.label;
  if (dest.kind === "computer") {
    target = {computer: dest.id, folder: dest.folder};
    place = leaf(dest.folder);
  } else if (dest.kind === "container") {
    target = {container: dest.hostId, containerName: dest.name, folder: dest.folder};
    place = leaf(dest.folder);
  } else if (dest.kind === "server") {
    target = {folder: dest.folder};
    place = leaf(dest.folder);
  } else if (here.container) {
    target = {container: here.container.hostId, containerName: here.container.name, folder: here.container.path};
    place = leaf(here.container.path);
  } else if (here.computer) {
    target = {computer: here.computer.id, folder: here.computer.rel};
    place = leaf(here.computer.rel);
  } else if (here.folder?.startsWith("/")) {
    target = {folder: here.folder};
    place = leaf(here.folder);
  }
  if (!target || !place.trim()) return null;
  return {name: place, dest: target, clips: [{id: clip.id, name: clipName}]};
}
