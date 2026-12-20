// Files: the server as a NAS. Browse, preview, upload, download, organise, share on the network.
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  mutate,
  query,
  type FileEntry,
  type Listing,
  type SmbShare,
  diskAll,
} from "../api";
import { useBootstrap, useDisk, useMachines, usePaceInterval, useUser } from "../data";
import { isOwner } from "../isOwner";
import { ComputerFolder } from "../fleet/ComputerFolder";
import { canMakeFolderIn, computerPlacePath, containerPlacePath, filePlaces, fileStillHosted, filesParent, parseComputerPlace, parseContainerPlace, parseGuestPlace, SERVER_FILES, toolbarNewFolderParent, withinScope, type FilesScope } from "../fleet/filePlaces";
import { ClipPasteSheet } from "../clips/ClipPasteSheet";
import { PasteMenu } from "../clips/PasteMenu";
import { fileClipInput, latestFileClip } from "../clips/view";
import { MORE_ICONS, MoreMenu, type MoreItem } from "../fleet/MoreMenu";
import { useExtraActions } from "../fleet/useExtraActions";
import { queryProblem, useBrowserOnline } from "../connection";
import { Icon, type IconName } from "../icons";
import { Card, CardHead, Sheet, SheetHeader, bytes, haptic, scrollPhoneToTop, useConfirm, usePortalRoot, useToast } from "../ui";
import { SearchField } from "./Apps";
import { useDesktop } from "../desktop/context";
import { canQuickTransfer, QuickTransferSheet, type TransferTarget } from "./QuickTransfer";
import { TransferJobs } from "../transfers/TransferJobs";
import { openTerminalWith } from "../terminalEvent";
import { containerAgent, isFileComputer } from "../swarm/guestLink";
import { safeSession } from "../safeStorage";
import { FileRoots, PlaceList, TreeChildren, type FileRoot, type TreeActions, type TreeMachine, type TreeSource } from "../fleet/FileTree";
import { copyText } from "../clipboard";
import { clipImage, clipText } from "../clips";
import { FileViewer } from "./viewer/FileViewer";
import { actionsForItems, asFileSearch, batchToast, FILES_LIST_PAGE, filesListMoreLeft, filesPathToStore, nice, offersDownload, pasteTransfer, readStoredFilesPath, searchMatchNote, selectionAfterQuery, showFileTransferList, type BatchKind, type PasteDest } from "./filesRules";
import { canSubmitNamePrompt, collectUploadDirs, type DirectoryHandleLike, emptyFolderUploadHint, type FavoriteItem, favoritePath, fileKindLabel, filesSearching, filterUnsyncedPhotos, photosAlreadyThere, folderPickerRoots, handleFileDragEnter, handleFileDragOver, handleFileDrop, isServedFilePlace, pickDirectoryFromWindow, readDirectoryHandle, readDroppedEntries, reduceUploadMkdir, sharePasswordAction, sharePasswordLabel, shouldActivateRowOnKey, showFolderEmpty, UPLOAD_REFRESH_KEYS, uploadRelBlocked, type UploadBatch, type UploadMkdirState } from "../filesHelpers";
import { uploadOne, type UploadItem } from "../fileUpload";

// ---- helpers --------------------------------------------------------------------
const isDir = (f: FileEntry) => f.type === "directory";
function pasteDestFor(source: TreeSource, folder: string): PasteDest {
  if (source.kind === "container") return {kind: "container", hostId: source.hostId, name: source.name, folder};
  if (source.kind === "computer") return {kind: "computer", id: source.id, folder};
  return {kind: "server", folder};
}
function offeredToServer(path: string): boolean {
  if (parseComputerPlace(path)?.rel) return true;
  const box = parseContainerPlace(path);
  return !!box && box.path !== "/";
}
function folderOf(filePath: string): string {
  const i = filePath.lastIndexOf("/");
  if (i <= 0) return "/Home";
  return filePath.slice(0, i);
}
function withinPin(root: string, next: string | null): boolean {
  if (!next) return false;
  return next === root || next.startsWith(`${root}/`);
}
// A pipe or socket is not a file. serveFile refuses it; the row must not offer Download or View.
const offersFile = (f: FileEntry) =>
  (f.operations as readonly string[]).includes("download");
const enc = encodeURIComponent;
export const viewUrl = (path: string) => `/api/files/view?path=${enc(path)}`;
export const downloadUrl = (paths: string[]) =>
  `/api/files/download?${paths.map((p) => `path=${enc(p)}`).join("&")}`;
const thumbUrl = (f: FileEntry) =>
  f.thumbnail
    ? `/api/files/thumbnail/${enc(f.thumbnail)}?path=${enc(f.path)}`
    : null;
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const ext = (name: string) =>
  name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";

function Shelf({title, empty, rows}: {title: string; empty: string; rows: {key: string; name: string; sub: string; favorite: boolean; onOpenLocation: () => void; onOpen?: () => void; onFavorite: () => void}[]}) {
  return (
    <details className="nu-recent">
      <summary>
        <Icon name="chevron" size={16} className="chev" />
        {title}
      </summary>
      <div className="nu-recent-body">
        {rows.length === 0 ? (
          <p className="quiet">{empty}</p>
        ) : (
          <ul>
            {rows.map((row) => (
              <li key={row.key}>
                <div
                  className="nu-recent-row"
                  role="button"
                  tabIndex={0}
                  onClick={() => row.onOpen?.()}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    row.onOpen?.();
                  }}
                >
                  <div className="nu-recent-meta">
                    <b>{row.name}</b>
                    <span>{row.sub}</span>
                  </div>
                  <div className="nu-recent-actions">
                    <button type="button" aria-pressed={row.favorite} aria-label={row.favorite ? `Unfavorite ${row.name}` : `Favorite ${row.name}`} onClick={(e) => (e.stopPropagation(), row.onFavorite())}>
                      <Icon name={row.favorite ? "star-filled" : "star"} size={16} />
                    </button>
                    <button type="button" onClick={(e) => (e.stopPropagation(), row.onOpenLocation())}>
                      <Icon name="folder" size={16} />
                      Open Location
                    </button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

type Kind =
  | "folder"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "sheet"
  | "doc"
  | "zip"
  | "disc"
  | "file";
function kindOf(f: FileEntry): Kind {
  if (isDir(f)) return "folder";
  const t = f.type;
  const e = ext(f.name);
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  if (t === "application/pdf") return "pdf";
  if (
    t.startsWith("text/") ||
    [
      "md",
      "json",
      "yml",
      "yaml",
      "log",
      "conf",
      "sh",
      "js",
      "ts",
      "py",
      "csv",
      "env",
      "toml",
      "ini",
      "xml",
    ].includes(e)
  )
    return "text";
  if (
    /spreadsheet|excel|csv/.test(t) ||
    ["xlsx", "xls", "numbers", "ods"].includes(e)
  )
    return "sheet";
  if (
    /word|document|rtf/.test(t) ||
    ["doc", "docx", "pages", "odt"].includes(e)
  )
    return "doc";
  if (
    /zip|tar|gzip|7z|rar|compressed/.test(t) ||
    ["zip", "gz", "tgz", "tar", "7z", "rar", "xz"].includes(e)
  )
    return "zip";
  if (
    /iso9660|disk-image/.test(t) ||
    ["iso", "img", "qcow2", "dmg"].includes(e)
  )
    return "disc";
  return "file";
}
const KIND_LOOK: Record<Kind, { icon: IconName; color: string }> = {
  folder: { icon: "folder-filled", color: "#60a5fa" },
  image: { icon: "image", color: "#f472b6" },
  video: { icon: "video", color: "#c084fc" },
  audio: { icon: "music", color: "#fb923c" },
  pdf: { icon: "pdf", color: "#f87171" },
  text: { icon: "file-text", color: "#a1a1aa" },
  sheet: { icon: "sheet", color: "#4ade80" },
  doc: { icon: "doc", color: "#60a5fa" },
  zip: { icon: "zip", color: "#facc15" },
  disc: { icon: "disc", color: "#2dd4bf" },
  file: { icon: "file", color: "#a1a1aa" },
};
const ago = (t: number) => {
  const d = (Date.now() - t) / 1000;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)} min ago`;
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)} d ago`;
  return new Date(t).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year:
      new Date(t).getFullYear() === new Date().getFullYear()
        ? undefined
        : "numeric",
  });
};
const PLACE_NAMES: Record<string, string> = {
  "/Home": "Home",
  "/Apps": "App data",
  "/External": "External drives",
  "/Network": "Network",
  "/Trash": "Trash",
  "/Backups": "Backups",
  "/Machines": "Machines",
};
// Photos synced from your phone or computer live here (a normal folder in Home).
const PHOTOS = "/Home/Photos";
const titleOf = (path: string) => PLACE_NAMES[path] ?? baseName(path);
const pickerTitle = (dir: string, places: {path: string; name: string}[]) => {
  const place = places.find((p) => dir === p.path || dir.startsWith(`${p.path}/`));
  if (place && dir === place.path) return place.name;
  if (dir.startsWith("::")) return baseName(dir) || place?.name || "Folder";
  return titleOf(dir);
};

function FileIcon({ f, size = 44 }: { f: FileEntry; size?: number }) {
  const [failed, setFailed] = useState(false);
  const k = kindOf(f);
  const look = KIND_LOOK[k];
  const thumb = thumbUrl(f);
  if (thumb && !failed)
    return (
      <span className="file-icon thumb" style={{ width: size, height: size }}>
        <img
          src={thumb}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
          draggable={false}
        />
      </span>
    );
  return (
    <span
      className="file-icon"
      style={{ width: size, height: size, "--c": look.color } as CSSProperties}
    >
      <Icon name={look.icon} size={size * 0.52} stroke={1.6} />
    </span>
  );
}

// ---- data ---------------------------------------------------------------------------
function useListing(path: string | null, sort: "name" | "modified" | "size", limit?: number) {
  return useQuery({
    queryKey: ["files.list", path, sort, limit ?? 0],
    queryFn: () =>
      query<Listing>("files.list", {
        path,
        sortBy: sort,
        sortOrder: sort === "name" ? "ascending" : "descending",
        ...(limit ? { limit } : {}),
      }),
    enabled: !!path && !path.startsWith("::"),
    refetchInterval: 15_000,
  });
}

function useFileAction() {
  const qc = useQueryClient();
  const toast = useToast();
  return async (path: string, input: unknown, done?: string) => {
    try {
      const result = await mutate(path, input);
      if (done) toast(done);
      return result;
    } catch (e) {
      toast(nice((e as Error).message), true);
      throw e;
    } finally {
      qc.invalidateQueries({ queryKey: ["files.list"] });
      qc.invalidateQueries({ queryKey: ["files.favorites"] });
      qc.invalidateQueries({ queryKey: ["files.recents"] });
      qc.invalidateQueries({ queryKey: ["files.fleetRecents"] });
      qc.invalidateQueries({ queryKey: ["swarm.files.list"] });
      qc.invalidateQueries({ queryKey: ["swarm.files.recents"] });
      qc.invalidateQueries({ queryKey: ["containers.files"] });
      qc.invalidateQueries({ queryKey: ["files.shares"] });
      qc.invalidateQueries({ queryKey: ["files.search"] });
    }
  };
}

// ---- uploads ----------------------------------------------------------------------------
type Upload = {
  id: number;
  name: string;
  loaded: number;
  total: number;
  state: "uploading" | "done" | "error";
  error?: string;
};

function containerUploadTarget(dir: string, rel: string | undefined, fileName: string) {
  const box = parseContainerPlace(dir);
  if (!box) return null;
  const leaf = rel || fileName;
  if (!leaf || leaf.split("/").some((part) => !part || part === "." || part === "..")) return null;
  const guest = box.path === "/" ? `/${leaf}` : `${box.path}/${leaf}`;
  return {box, guest};
}

export function uploadContainerFile(
  item: UploadItem,
  dir: string,
  onProgress: (loaded: number) => void,
): Promise<void> {
  const target = containerUploadTarget(dir, item.rel, item.file.name);
  if (!target) return Promise.reject(new Error("Choose a folder"));
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/containers/files/upload?name=${enc(target.box.name)}&path=${enc(target.guest)}${target.box.hostId === "server" ? "" : `&hostId=${enc(target.box.hostId)}`}`);
    xhr.setRequestHeader("x-omarchy-server", "1");
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let message = `Upload failed (${xhr.status})`;
      try {
        message = JSON.parse(xhr.responseText)?.error?.message ?? message;
      } catch {
        /* not JSON */
      }
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error("Connection lost"));
    xhr.send(item.file);
  });
}

function useUploads(onDone: () => void) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const toast = useToast();
  const start = async (input: FileList | File[] | UploadItem[] | UploadBatch, dir: string) => {
    const raw = "dirs" in input ? input.files : input;
    const extraDirs = "dirs" in input ? input.dirs : [];
    const items: UploadItem[] = Array.from(raw as ArrayLike<File | UploadItem>).map((x) =>
      x instanceof File
        ? { file: x, rel: (x as File & { webkitRelativePath?: string }).webkitRelativePath || undefined }
        : x,
    );
    const dirs = collectUploadDirs(items, extraDirs);
    if (!items.length && !dirs.length) return;
    const boxed = parseContainerPlace(dir);
    if (boxed) {
      haptic(8);
      const ids = items.map(() => Math.random());
      if (items.length) {
        setUploads((u) => [
          ...u,
          ...items.map((it, i) => ({
            id: ids[i],
            name: it.rel ?? it.file.name,
            loaded: 0,
            total: it.file.size,
            state: "uploading" as const,
          })),
        ]);
      }
      let mkdirState: UploadMkdirState = { failed: [], shown: false };
      for (const d of dirs) {
        if (mkdirState.failed.some((f) => d === f || d.startsWith(`${f}/`))) continue;
        const target = containerUploadTarget(dir, d, d);
        let message: string | null = target ? null : "Choose a folder";
        if (target) {
          try {
            await mutate("containers.mkdir", {
              name: boxed.name,
              path: target.guest,
              ...(boxed.hostId !== "server" ? {hostId: boxed.hostId} : {}),
            });
          } catch (e) {
            message = (e as Error).message;
          }
        }
        const step = reduceUploadMkdir(mkdirState, d, message);
        mkdirState = { failed: step.failed, shown: step.shown };
        if (step.toast) toast(`${d}: ${nice(step.toast)}`, true);
      }
      if (!items.length) {
        onDone();
        if (!mkdirState.failed.length) toast(dirs.length === 1 ? "Folder created" : `${dirs.length} folders created`);
        return;
      }
      let next = 0;
      let failed = 0;
      const worker = async () => {
        while (next < items.length) {
          const i = next++;
          const it = items[i];
          if (uploadRelBlocked(it.rel, mkdirState.failed)) {
            setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, state: "error", error: "Skipped" } : x)));
            continue;
          }
          try {
            await uploadContainerFile(it, dir, (loaded) =>
              setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, loaded } : x))),
            );
            setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, state: "done", loaded: x.total } : x)));
          } catch (e) {
            failed++;
            setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, state: "error", error: (e as Error).message } : x)));
            if (failed <= 3) toast(`${it.rel ?? it.file.name}: ${nice((e as Error).message)}`, true);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
      onDone();
      window.setTimeout(() => setUploads((u) => (u.some((x) => x.state !== "done") ? u : [])), 2500);
      return;
    }
    haptic(8);
    const ids = items.map(() => Math.random());
    if (items.length) {
      setUploads((u) => [
        ...u,
        ...items.map((it, i) => ({
          id: ids[i],
          name: it.rel ?? it.file.name,
          loaded: 0,
          total: it.file.size,
          state: "uploading" as const,
        })),
      ]);
    }
    // Folder uploads: make the folders first (parents before children). One that already
    // exists is fine. Any other mkdir error is shown once; files under that folder are not
    // uploaded, so a permission error is not reported again as "no longer exists".
    let mkdirState: UploadMkdirState = { failed: [], shown: false };
    for (const d of dirs) {
      if (mkdirState.failed.some((f) => d === f || d.startsWith(`${f}/`))) continue;
      let message: string | null = null;
      try {
        await mutate("files.createDirectory", { path: `${dir}/${d}` });
      } catch (e) {
        message = (e as Error).message;
      }
      const step = reduceUploadMkdir(mkdirState, d, message);
      mkdirState = { failed: step.failed, shown: step.shown };
      if (step.toast) toast(`${d}: ${nice(step.toast)}`, true);
    }
    const dirFailed = mkdirState.failed.length > 0;
    if (!items.length) {
      onDone();
      if (!dirFailed) toast(dirs.length === 1 ? "Folder created" : `${dirs.length} folders created`);
      return;
    }
    let jobId: string | null = null;
    let sent = 0;
    try {
      const started = await mutate<{id?: string} | null>("transfers.begin", {
        kind: "upload",
        name: dir.split("/").pop() || "Home",
        total: items.length,
      });
      jobId = started?.id ?? null;
    } catch {
      jobId = null;
    }
    // Three at a time, so a folder of hundreds of files doesn't swamp the connection.
    let next = 0;
    let failed = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        const it = items[i];
        if (uploadRelBlocked(it.rel, mkdirState.failed)) {
          setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, state: "error", error: "Skipped" } : x)));
          continue;
        }
        try {
          await uploadOne(it, dir, (loaded) =>
            setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, loaded } : x))),
          );
          setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, state: "done", loaded: x.total } : x)));
          sent += 1;
          if (jobId) {
            const done = sent;
            void mutate("transfers.progress", {id: jobId, done, total: items.length, step: it.rel ?? it.file.name}).catch(() => {});
          }
        } catch (e) {
          failed++;
          setUploads((u) => u.map((x) => (x.id === ids[i] ? { ...x, state: "error", error: (e as Error).message } : x)));
          if (failed <= 3) toast(`${it.rel ?? it.file.name}: ${nice((e as Error).message)}`, true);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, items.length) }, worker));
    if (jobId) {
      await mutate("transfers.finish", {
        id: jobId,
        ok: failed === 0,
        error: failed ? `${failed === 1 ? "1 file" : `${failed} files`} didn’t upload` : undefined,
      }).catch(() => {});
    }
    onDone();
    window.setTimeout(() => setUploads((u) => (u.some((x) => x.state !== "done") ? u : [])), 2500);
  };
  const clear = () => setUploads((u) => u.filter((x) => x.state === "uploading"));
  return { uploads, start, clear };
}

// Files and folders dropped from the computer. Folders are walked so their structure is kept.
async function droppedItems(dt: DataTransfer): Promise<UploadBatch> {
  const entries = [...dt.items]
    .map((i) => (i.kind === "file" ? (i as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntry | null }).webkitGetAsEntry?.() : null))
    .filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return { files: [...dt.files].map((file) => ({ file })), dirs: [] };
  return readDroppedEntries(entries);
}

// ---- screen -----------------------------------------------------------------------------
type Place = {
  path: string;
  label: string;
  icon: IconName;
  color: string;
  sub?: string;
};

export function Files({ initialPath, windowId, scope, pinned = false }: { initialPath?: string; windowId?: string; scope?: FilesScope; pinned?: boolean } = {}) {
  const portalRoot = usePortalRoot();
  const boot = useBootstrap();
  const user = useUser();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const act = useFileAction();
  const disk = useDisk();
  const storageId = windowId ?? (scope ? `machine:${scope.kind === "computer" ? scope.id : "server"}` : undefined);
  const pinRoot = pinned ? (initialPath ?? null) : null;
  const [nav, setNav] = useState(() => {
    const start = withinScope(scope, readStoredFilesPath(storageId, initialPath ?? (scope ? null : undefined), (key) => safeSession.get(key)));
    const next = pinRoot && !withinPin(pinRoot, start) ? pinRoot : start;
    return {entries: [next] as (string | null)[], index: 0};
  });
  const path = nav.entries[nav.index] ?? null;
  const [listLimit, setListLimit] = useState(FILES_LIST_PAGE);
  const [q, setQ] = useState("");
  const searching = filesSearching(q);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<FileEntry | null>(null);
  // The full-window viewer: the files you can step through, and where you started.
  const [preview, setPreview] = useState<FileEntry | null>(null);
  const [pasteBook, setPasteBook] = useState(false);
  const [pasteDest, setPasteDest] = useState<PasteDest>({kind: "here"});
  const [picker, setPicker] = useState<{
    mode: "move" | "copy";
    paths: string[];
  } | null>(null);
  const [prompt, setPrompt] = useState<{
    kind: "folder" | "rename";
    entry?: FileEntry;
    parent?: string;
  } | null>(null);
  // The folder whose network sharing is open (share it, or see and change how it's shared).
  const [shareFor, setShareFor] = useState<{ path: string; name: string } | null>(null);
  // Quick transfer (desktop layout): a QR code for a phone, and the right-click menu on empty space.
  const desk = useDesktop();
  const deskMode = !!desk;
  const slideSeq = useRef(0);
  const [slides, setSlides] = useState<{id: string; path: string; name: string}[]>([]);
  const noteRecent = (filePath: string, directory: boolean) => {
    void mutate("files.touchRecent", {path: filePath, directory})
      .then(() => qc.invalidateQueries({queryKey: ["files.recents"]}))
      .catch(() => {});
  };
  const openFolder = (folderPath: string, name?: string) => {
    const next = withinScope(scope, folderPath);
    if (!next) return;
    const label = name || titleOf(next);
    noteRecent(next, true);
    haptic(5);
    if (desk) {
      desk.open("files", {path: next, name: label, pinned: true}, {newWindow: true});
      return;
    }
    const id = `slide-${++slideSeq.current}`;
    setSlides((cur) => [...cur, {id, path: next, name: label}]);
  };
  const [transfer, setTransfer] = useState<TransferTarget | null>(null);
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const rowApi = useRef({
    activate: (_f: FileEntry) => {},
    download: (_paths: string[]) => {},
    more: (_f: FileEntry) => {},
    menu: (_f: FileEntry) => {},
    long: (_f: FileEntry) => {},
  });
  const onRowActivate = useCallback((f: FileEntry) => rowApi.current.activate(f), []);
  const onRowMenu = useCallback((f: FileEntry) => rowApi.current.menu(f), []);
  const onRowLong = useCallback((f: FileEntry) => rowApi.current.long(f), []);
  const [openFolders, setOpenFolders] = useState<Set<string>>(() => new Set());
  const toggleFolder = useCallback((f: FileEntry) => {
    haptic(5);
    setOpenFolders((cur) => {
      const next = new Set(cur);
      if (next.has(f.path)) next.delete(f.path);
      else next.add(f.path);
      return next;
    });
  }, []);
  const onRowEnter = useCallback((f: FileEntry) => rowApi.current.activate(f), []);
  const refresh = () => {
    for (const key of UPLOAD_REFRESH_KEYS) qc.invalidateQueries({ queryKey: [...key] });
    qc.invalidateQueries({ queryKey: ["files.search"] });
    qc.invalidateQueries({ queryKey: ["containers.files"] });
  };
  const { uploads, start: upload, clear: clearUploads } = useUploads(refresh);

  useEffect(() => {
    const stored = filesPathToStore(storageId, path);
    if (stored.value === null) safeSession.remove(stored.key);
    else safeSession.set(stored.key, stored.value);
    setSelected(new Set());
    setOpenFolders(new Set());
    setListLimit(FILES_LIST_PAGE);
  }, [path, storageId]);
  // A new search hides the previous rows, so a selection from that folder must not stay live.
  // The same query (a folder refresh) keeps the selection.
  const seenQuery = useRef(q);
  useEffect(() => {
    const previous = seenQuery.current;
    seenQuery.current = q;
    setSelected((current) => selectionAfterQuery(current, previous, q));
  }, [q]);

  const listing = useListing(path, "name", listLimit);
  const searchPath =
    path && (path === "/Home" || path === "/Trash" || path.startsWith("/Home/") || path.startsWith("/Trash/"))
      ? path
      : "/Home";
  const owner = isOwner(user.data);
  const recents = useQuery({
    queryKey: ["files.recents"],
    queryFn: () => query<FileEntry[]>("files.recents"),
    enabled: !pinned,
  });
  const favorites = useQuery({
    queryKey: ["files.favorites"],
    queryFn: () => query<FavoriteItem[]>("files.favorites"),
  });
  const machines = useMachines();
  const swarmPace = usePaceInterval("list", "swarm", 3000);
  const swarm = useQuery({
    queryKey: ["swarm.list"],
    queryFn: () => query<{ id: string; name: string; online: boolean; guestOf?: string; containerOf?: string; allowed?: { files?: boolean }; on?: { files?: boolean } }[]>("swarm.list"),
    enabled: owner,
    refetchInterval: swarmPace,
  });
  const containerRows = useQuery({
    queryKey: ["containers.list"],
    queryFn: () => query<{name: string; status: string; hostId?: string}[]>("containers.list"),
    enabled: owner && !scope,
    refetchInterval: 15_000,
  });
  const computerFiles = filePlaces(
    (swarm.data ?? [])
      .filter((a) => !a.guestOf)
      .map((a) => ({
      id: a.id,
      name: a.name,
      online: a.online,
      filesGranted: !!(a.allowed?.files && a.on?.files),
    })),
    (machines.data ?? []).filter((m) => m.id !== "desktop").map((m) => {
      const agent = (swarm.data ?? []).find((a) => a.guestOf === m.id);
      const granted = !!(agent?.online && agent.allowed?.files && agent.on?.files);
      return {id: m.id, name: m.name, state: m.state, agentId: agent?.id, filesGranted: granted && m.state === "running"};
    }),
  );
  const shares = useQuery({
    queryKey: ["files.shares"],
    queryFn: () => query<SmbShare[]>("files.shares"),
    retry: false,
    enabled: owner,
  });
  const clipBook = useQuery({
    queryKey: ["clips.list"],
    queryFn: () => query<{clips: {id: string; kind: string; at: number; name?: string; label?: string}[]}>("clips.list"),
  });
  const search = useQuery({
    queryKey: ["files.search", q, searchPath],
    queryFn: () =>
      query<FileEntry[] | { files: FileEntry[]; truncated?: boolean }>("files.search", {
        query: q,
        maxResults: 100,
        path: searchPath,
      }),
    enabled: searching,
    staleTime: 10_000,
  });
  const found = asFileSearch(search.data);
  const favSet = useMemo(() => new Set((favorites.data ?? []).map(favoritePath)), [favorites.data]);
  const hostLive = {
    agentsKnown: !!owner && swarm.isSuccess,
    agents: swarm.data ?? [],
    machinesKnown: machines.isSuccess,
    machineIds: new Set((machines.data ?? []).map((m) => m.id)),
    containersKnown: !!owner && containerRows.isSuccess,
    containerNames: new Set((containerRows.data ?? []).map((c) => c.name)),
  };
  const stillHosted = (path: string) => fileStillHosted(path, hostLive);
  const shareMap = useMemo(
    () => new Map((shares.data ?? []).map((s) => [s.path, s])),
    [shares.data],
  );

  const go = (p: string | null) => {
    const next = withinScope(scope, p);
    if (pinRoot && !withinPin(pinRoot, next)) return;
    haptic(5);
    setQ("");
    scrollPhoneToTop();
    setNav({entries: [next], index: 0});
  };
  const inTrash = !!path && (path === "/Trash" || path.startsWith("/Trash/"));
  const selecting = selected.size > 0;
  const containerHere = path ? parseContainerPlace(path) : null;
  // Where uploads go: the folder you're in (if My Own Data Center says it's writable), or Home from the start page.
  // A container folder uploads through Incus. It is not a folder on this server.
  const writableHere =
    !!path && !path.startsWith("::") && !inTrash && listing.data?.operations?.includes("writable") !== false && !listing.error;
  const uploadDir = path === SERVER_FILES ? "/Home" : containerHere ? path : writableHere ? path : null;
  const canUpload = !!uploadDir;
  const uploadHint = !searching && !inTrash && !!path && (!path.startsWith("::") || !!containerHere) ? emptyFolderUploadHint(canUpload) : null;
  const finePointer = typeof matchMedia !== "undefined" && matchMedia("(pointer: fine)").matches;
  // iPhone/iPad Safari can't pick a whole folder; computers can.
  const canPickFolder = finePointer && ("showDirectoryPicker" in window || "webkitdirectory" in HTMLInputElement.prototype);
  const pickFolder = async () => {
    if (!uploadDir) return;
    const win = window as Window & { showDirectoryPicker?: () => Promise<DirectoryHandleLike> };
    if (!win.showDirectoryPicker) return folderInput.current?.click();
    try {
      const handle = await pickDirectoryFromWindow(win);
      if (!handle) return;
      const batch = await readDirectoryHandle(handle);
      if (batch.files.length || batch.dirs.length) upload(batch, uploadDir);
    } catch (e) {
      if ((e as Error).name !== "AbortError") toast((e as Error).message, true);
    }
  };
  const toggle = (f: FileEntry) => {
    haptic(6);
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(f.path)) n.delete(f.path);
      else n.add(f.path);
      return n;
    });
  };
  const activate = (f: FileEntry) => {
    if (selecting) return toggle(f);
    if (isDir(f)) return openFolder(f.path, f.name);
    noteRecent(f.path, false);
    haptic(6);
    if (inTrash || f.path.startsWith("/Trash/")) return setOpen(f);
    setPreview(f);
  };

  const places: Place[] = [
    { path: "/Home", label: "Home", icon: "home", color: "#3b82f6" },
    { path: PHOTOS, label: "Photos", icon: "image", color: "#ec4899" },
    { path: "::recents", label: "Recents", icon: "history", color: "#f59e0b" },
    { path: "::favorites", label: "Favorites", icon: "star", color: "#eab308" },
    { path: "/Apps", label: "App data", icon: "apps", color: "#8b5cf6" },
    { path: "/External", label: "Drives", icon: "usb", color: "#14b8a6" },
    { path: "/Network", label: "Network", icon: "server", color: "#0ea5e9" },
    { path: "/Trash", label: "Trash", icon: "trash", color: "#71717a" },
  ];
  const computerHere = path ? parseComputerPlace(path) : null;
  const guestHere = path ? parseGuestPlace(path) : null;
  const computerLabel = (id: string) => {
    const agent = swarm.data?.find((a) => a.id === id);
    if (!agent) return "Computer";
    if (agent.guestOf) return machines.data?.find((m) => m.id === agent.guestOf)?.name ?? agent.name;
    return agent.name;
  };
  const computerName = computerHere ? computerLabel(computerHere.id) : "";
  const machineNameFor = (id: string) => {
    if (scope?.kind === "computer" && scope.id === id) return scope.name;
    const agent = swarm.data?.find((a) => a.id === id);
    if (agent?.containerOf) return agent.containerOf;
    return computerLabel(id);
  };
  const guestName = guestHere ? (machines.data?.find((m) => m.id === guestHere.id)?.name ?? "Virtual machine") : "";
  const computerKnown = computerHere ? swarm.data?.find((a) => a.id === computerHere.id) : undefined;
  const computerBrowsable = !computerHere
    ? false
    : computerKnown
      ? !!(computerKnown.online && computerKnown.allowed?.files && computerKnown.on?.files)
      : !swarm.isFetched;
  const makeFolderAt = toolbarNewFolderParent(path, pinRoot);
  const canMakeFolder = canMakeFolderIn(makeFolderAt, {searching, selecting, writable: makeFolderAt === path ? canUpload : true, computerBrowsable});

  const recentQuery = recents;
  const recentSource: FileEntry[] = (recents.data ?? []).filter((f) => {
    if (!stillHosted(f.path)) return false;
    if (scope?.kind === "computer") return f.path.startsWith(`::computer/${scope.id}/`);
    if (scope?.kind === "container") return f.path.startsWith(`::container/${scope.hostId}/${scope.name}`);
    if (scope?.kind === "server") return !f.path.startsWith("::");
    return true;
  });

  // Items shown in the current view.
  const items: FileEntry[] = searching
      ? found.files
      : path === "::recents"
        ? recentSource
        : path === "::favorites"
          ? (favorites.data ?? []).flatMap(
              (p) => {
                const entry = (typeof p === "string" ? {
                  name: baseName(p) || p,
                  path: p,
                  type: "directory",
                  modified: 0,
                  operations: ["favorite"],
                } : p) as FileEntry;
                return stillHosted(entry.path) ? [entry] : [];
              },
            )
          : (listing.data?.files ?? []);
  const folderListing = !!path && !path.startsWith("::") && !searching;
  const activeQ = searching
      ? search
      : path === "::recents"
        ? recentQuery
        : path === "::favorites"
          ? favorites
          : listing;
  const browserOnline = useBrowserOnline();
  const fileProblem = path !== null || searching ? queryProblem(activeQ, browserOnline) : null;
  const showEmpty = showFolderEmpty({
    error: folderListing ? listing.error : activeQ.error,
    count: items.length,
    suppress: fileProblem != null && activeQ.data == null,
  });
  const loading = searching
      ? search.isLoading
      : path === "::recents"
        ? recentQuery.isLoading
        : path && !path.startsWith("::")
          ? listing.isLoading
          : false;

  const finishBatch = async (
    paths: string[],
    kind: BatchKind,
    run: (p: string) => Promise<unknown>,
  ) => {
    let succeeded = 0;
    for (const p of paths) {
      try {
        await run(p);
        succeeded++;
      } catch {
        // useFileAction already showed this call's error.
      }
    }
    const message = batchToast(succeeded, paths.length - succeeded, kind);
    if (message) toast(message);
    setSelected(new Set());
    setOpen(null);
  };
  const trashItems = async (paths: string[]) => {
    const ok = await confirm({
      title:
        paths.length === 1
          ? `Move “${baseName(paths[0])}” to Trash?`
          : `Move ${paths.length} items to Trash?`,
      body: "You can restore them from Trash later.",
      confirm: "Move to Trash",
      danger: true,
      icon: "trash",
    });
    if (!ok) return;
    await finishBatch(paths, "trash", async (p) => {
      await act("files.trash", { path: p });
      setPreview((current) => (current?.path === p ? null : current));
    });
  };
  const deleteForever = async (paths: string[]) => {
    const ok = await confirm({
      title:
        paths.length === 1
          ? `Delete “${baseName(paths[0])}” forever?`
          : `Delete ${paths.length} items forever?`,
      body: "This can’t be undone.",
      confirm: "Delete forever",
      danger: true,
      icon: "trash",
    });
    if (!ok) return;
    await finishBatch(paths, "delete", async (p) => {
      await act("files.delete", { path: p });
      setPreview((current) => (current?.path === p ? null : current));
    });
  };
  const restore = async (paths: string[]) => {
    await finishBatch(paths, "restore", (p) =>
      act("files.restore", { path: p, collision: "keep-both" }),
    );
  };
  const emptyTrash = async () => {
    if (
      !(await confirm({
        title: "Empty Trash?",
        body: "Everything in Trash is deleted forever.",
        confirm: "Empty Trash",
        danger: true,
        icon: "trash",
      }))
    )
      return;
    await act("files.emptyTrash", undefined, "Trash emptied").catch(() => {});
  };
  const download = (paths: string[]) => {
    haptic(6);
    const computer = paths.length === 1 ? parseComputerPlace(paths[0]) : null;
    const box = paths.length === 1 ? parseContainerPlace(paths[0]) : null;
    if (box) {
      const a = document.createElement("a");
      a.href = `/api/containers/files/download?name=${enc(box.name)}&path=${enc(box.path)}${box.hostId === "server" ? "" : `&hostId=${enc(box.hostId)}`}`;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast(box.path.endsWith("/") ? "Downloading as a zip" : "Downloading");
      return;
    }
    if (computer) {
      void (async () => {
        try {
          const res = await query<{ data?: string; name?: string }>("swarm.files.read", { id: computer.id, path: computer.rel });
          if (!res.data) throw new Error("That file has nothing to download");
          const raw = Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([raw]));
          const a = document.createElement("a");
          a.href = url;
          a.download = res.name || baseName(paths[0]);
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          toast("Downloading");
        } catch (e) {
          toast((e as Error).message, true);
        }
      })();
      return;
    }
    const a = document.createElement("a");
    a.href = downloadUrl(paths);
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(paths.length > 1 ? "Downloading as a zip" : "Downloading");
  };
  const toggleFavorite = (p: string) =>
    act(
      favSet.has(p) ? "files.removeFavorite" : "files.addFavorite",
      { path: p },
      favSet.has(p) ? "Removed from Favorites" : "Added to Favorites",
    );
  const toggleShare = (f: FileEntry) => {
    setOpen(null);
    setShareFor({ path: f.path, name: f.name });
  };
  const used = disk.data ? (diskAll(disk.data).total > 0 ? diskAll(disk.data).used / diskAll(disk.data).total : 0) : 0;

  // The machine Files runs on is called the host server here, next to its computers and VMs.
  const serverName = "Host server";
  const heading =
    path === null
      ? scope?.kind === "computer" || scope?.kind === "container"
        ? scope.name
        : scope?.kind === "server"
          ? serverName
          : "Files"
      : guestHere
        ? guestName
        : containerHere
          ? containerHere.path.split("/").filter(Boolean).pop() || containerHere.name
        : computerHere
          ? computerHere.rel.split("/").filter(Boolean).pop() || computerName
          : path === SERVER_FILES
          ? serverName
          : path === "::recents"
            ? "Recents"
            : path === "::favorites"
              ? "Favorites"
              : titleOf(path);
  const onServer = !!path && !computerHere && !guestHere && !containerHere;
  const machineRoot = path === null && !searching;
  const latestClip = latestFileClip(clipBook.data?.clips ?? []);
  const folderOpen = !searching && !selecting && !inTrash && ((!!path && path.startsWith("/") && !path.startsWith("/Trash")) || !!(computerHere && computerBrowsable));
  const serverPlacesView = path === SERVER_FILES && !searching;
  // Connected computers and the virtual machines running on this server, each a tree of its files.
  const agentsAll = swarm.data ?? [];
  const treeMachines: TreeMachine[] = [
    ...agentsAll
      .filter((a) => isFileComputer(a))
      .map((a) => {
        const filesOn = !!(a.allowed?.files && a.on?.files);
        return {
          key: `computer:${a.id}`,
          name: a.name,
          kind: "computer" as const,
          agentId: a.id,
          ready: a.online && filesOn,
          note: !a.online ? "Offline" : !a.allowed?.files ? "Files isn’t allowed" : !a.on?.files ? "Files is off · Machines" : "Home folder",
        };
      }),
    ...(machines.data ?? [])
      .filter((m) => m.id !== "desktop" && m.state === "running")
      .map((m) => {
        const agent = agentsAll.find((a) => a.guestOf === m.id);
        const filesOn = !!(agent?.allowed?.files && agent?.on?.files);
        return {
          key: `vm:${m.id}`,
          name: m.name,
          kind: "vm" as const,
          agentId: agent?.id,
          ready: !!agent?.online && filesOn,
          note: !agent ? "Install the connector to browse" : !agent.online ? "Connector offline" : !filesOn ? "Files is off · Machines" : "Virtual machine",
        };
      }),
  ];
  const toServerOf = (paths: string[]) => {
    const places = paths.map((item) => parseComputerPlace(item));
    const head = places[0];
    if (head?.rel && places.every((item) => item?.rel && item.id === head.id)) return {machine: machineNameFor(head.id), paths};
    const boxes = paths.map((item) => parseContainerPlace(item));
    const box = boxes[0];
    if (box && box.path !== "/" && boxes.every((item) => item && item.hostId === box.hostId && item.name === box.name && item.path !== "/")) return {machine: box.name, paths};
    return null;
  };
  const sendToServer = (paths: string[]) => {
    const head = toServerOf(paths);
    if (!head) return;
    void (async () => {
      try {
        await mutate("transfers.toServer", {machine: head.machine, paths});
        void qc.invalidateQueries({queryKey: ["transfers.list"]});
        void qc.invalidateQueries({queryKey: ["toasts.list"]});
        setSelected(new Set());
      } catch (e) {
        toast(nice((e as Error).message), true);
      }
    })();
  };
  const treePlace = (source: TreeSource, rel: string) => {
    if (source.kind === "server") return rel;
    if (source.kind === "container") return containerPlacePath(source.hostId, source.name, rel);
    return computerPlacePath(source.id, rel);
  };
  const treeActions: TreeActions = {
    onOpenFolder: (source, p) => {
      if (source.kind === "server") return openFolder(p);
      if (source.kind === "container") {
        const next = containerPlacePath(source.hostId, source.name, p);
        if (next) openFolder(next, p.split("/").filter(Boolean).pop());
        return;
      }
      const next = computerPlacePath(source.id, p);
      if (next) openFolder(next, p.split("/").filter(Boolean).pop());
    },
    onOpenFile: (source, node) => {
      if (source.kind === "server") return node.entry ? openShown(node.entry) : undefined;
      if (source.kind === "container") {
        const place = containerPlacePath(source.hostId, source.name, node.path);
        if (!place) return;
        setPreview({
          name: node.name,
          path: place,
          type: "application/octet-stream",
          size: node.size ?? 0,
          modified: 0,
          operations: [],
        });
        return;
      }
      const place = computerPlacePath(source.id, node.path);
      if (!place) return;
      noteRecent(place, false);
      setPreview({
        name: node.name,
        path: place,
        type: "application/octet-stream",
        size: node.size ?? 0,
        modified: 0,
        operations: ["copy", "move", "rename", "trash", "favorite"],
      });
    },
    onCopy: (source, node) => {
      const place = treePlace(source, node.path);
      if (!place) return;
      rememberClip([place]);
    },
    onToServer: (source, node) => {
      if (source.kind === "container") {
        const place = containerPlacePath(source.hostId, source.name, node.path);
        if (place) sendToServer([place]);
        return;
      }
      if (source.kind !== "computer") return;
      const place = computerPlacePath(source.id, node.path);
      if (place) sendToServer([place]);
    },
    onCut: (source, node) => {
      const place = treePlace(source, node.path);
      if (!place) return;
      setPicker({mode: "move", paths: [place]});
      rememberClip([place], true);
    },
    onNewFolder: (source, node) => {
      const place = treePlace(source, node.path);
      if (!place) return;
      setPrompt({kind: "folder", parent: place});
    },
    onDelete: (source, node) => {
      if (source.kind === "server") {
        if (node.entry) void trashItems([node.entry.path]);
        return;
      }
      if (source.kind === "container") {
        const guest = node.path;
        void (async () => {
          const ok = await confirm({
            title: `Move “${node.name}” to Trash?`,
            body: "It moves to /.Trash in this container. You can open that folder to get it back.",
            confirm: "Move to Trash",
            danger: true,
            icon: "trash",
          });
          if (!ok) return;
          try {
            await mutate("containers.trash", {name: source.name, path: guest, ...(source.hostId !== "server" ? {hostId: source.hostId} : {})});
            toast("Moved to Trash");
          } catch (e) {
            toast(nice((e as Error).message), true);
          } finally {
            qc.invalidateQueries({queryKey: ["containers.files", source.hostId, source.name]});
          }
        })();
        return;
      }
      if (source.kind !== "computer") return;
      const remote = node.path.startsWith("/") ? node.path : `/Home/${node.path}`;
      void (async () => {
        const ok = await confirm({
          title: `Move “${node.name}” to Trash?`,
          body: "You can restore them from Trash later.",
          confirm: "Move to Trash",
          danger: true,
          icon: "trash",
        });
        if (!ok) return;
        try {
          await mutate("swarm.files.trash", {id: source.id, path: remote});
          toast("Moved to Trash");
        } catch (e) {
          toast(nice((e as Error).message), true);
        } finally {
          qc.invalidateQueries({queryKey: ["swarm.files.list", source.id]});
        }
      })();
    },
    onRename: (source, node) => {
      const place = node.entry?.path ?? treePlace(source, node.path);
      if (!place) return;
      setPrompt({
        kind: "rename",
        entry: node.entry ?? {
          name: node.name,
          path: place,
          type: node.dir ? "directory" : "application/octet-stream",
          modified: 0,
          operations: ["rename"],
        },
      });
    },
    onFavorite: (source, node) => {
      if (source.kind === "container") return;
      const place = node.entry?.path ?? treePlace(source, node.path);
      if (place) toggleFavorite(place);
    },
    onDownload: (source, node) => {
      if (source.kind === "container") {
        const place = containerPlacePath(source.hostId, source.name, node.path);
        if (place) download([place]);
        return;
      }
      if (source.kind !== "server") return;
      const place = node.entry?.path ?? (node.path.startsWith("/") ? node.path : null);
      if (place) download([place]);
    },
    onShare: owner
      ? (source, node) => {
          if (source.kind !== "server") return;
          const place = node.entry?.path ?? (node.path.startsWith("/") ? node.path : "");
          if (!place.startsWith("/Home/")) return;
          setShareFor({path: place, name: node.name});
        }
      : undefined,
    paste: {
      clipboard: !!latestClip,
      onClipboard: (source, folder) => {
        if (!latestClip) return;
        if (source.kind === "container") {
          void pasteClip(latestClip, {kind: "container", hostId: source.hostId, name: source.name, folder});
          return;
        }
        void pasteClip(latestClip, pasteDestFor(source, folder));
      },
      onClipBook: (source, folder) => {
        if (source.kind === "container") setPasteDest({kind: "container", hostId: source.hostId, name: source.name, folder});
        else setPasteDest(pasteDestFor(source, folder));
        setPasteBook(true);
      },
    },
  };
  const servedPlaces = places.filter((p) => isServedFilePlace(p.path)).map((p) => ({key: p.path, name: p.label, path: p.path, icon: p.icon}));
  const serverRoot: FileRoot = {
    key: "server",
    name: serverName,
    note: boot.server?.device || "This server",
    icon: "server",
    ready: true,
    startOpen: scope?.kind === "server",
    onOpen: () => openFolder(SERVER_FILES, serverName),
    places: servedPlaces,
  };
  const filesReady = (agent: {online: boolean; allowed?: {files?: boolean}; on?: {files?: boolean}} | undefined) =>
    !!(agent?.online && agent.allowed?.files && agent.on?.files);
  const containerRoots: FileRoot[] = (scope ? [] : containerRows.data ?? []).flatMap((row) => {
    const hostId = row.hostId || "server";
    const linked = containerAgent(agentsAll, row.name, hostId);
    const agent = linked && !linked.guestOf && filesReady(linked) ? linked : undefined;
    if (agent) {
      const place = computerPlacePath(agent.id);
      if (!place) return [];
      const root: FileRoot = {
        key: `computer:${agent.id}`,
        name: row.name,
        note: "Home folder",
        icon: "server",
        ready: true,
        onOpen: () => openFolder(place, row.name),
        tree: {source: {kind: "computer", id: agent.id}, path: ""},
      };
      return [root];
    }
    if (row.status !== "running") return [];
    const place = containerPlacePath(hostId, row.name, "/");
    if (!place) return [];
    const root: FileRoot = {
      key: `container:${hostId}:${row.name}`,
      name: row.name,
      note: "Container",
      icon: "server",
      ready: true,
      onOpen: () => openFolder(place, row.name),
      tree: {source: {kind: "container", name: row.name, hostId}, path: "/"},
    };
    return [root];
  });
  const machineRoots: FileRoot[] = treeMachines.map((m) => ({
    key: m.key,
    name: m.name,
    note: m.note,
    icon: m.kind === "vm" ? "machine" : "devices",
    ready: !!(m.ready && m.agentId),
    onOpen: () => {
      if (!m.agentId) return;
      const next = computerPlacePath(m.agentId);
      if (next) openFolder(next, m.name);
    },
    tree: m.agentId ? {source: {kind: "computer", id: m.agentId}, path: ""} : undefined,
  }));
  const scopedComputer = scope?.kind === "computer" ? treeMachines.find((m) => m.agentId === scope.id) : undefined;
  const fileRoots: FileRoot[] =
    scope?.kind === "computer"
      ? [
          {
            key: scope.id,
            name: scope.name,
            note: scopedComputer?.note,
            icon: scopedComputer?.kind === "vm" ? "machine" : "devices",
            ready: true,
            startOpen: true,
            onOpen: () => {
              const next = computerPlacePath(scope.id);
              if (next) openFolder(next, scope.name);
            },
            tree: {source: {kind: "computer", id: scope.id}, path: ""},
          },
        ]
      : scope?.kind === "container"
        ? [
            {
              key: `container:${scope.hostId}:${scope.name}`,
              name: scope.name,
              note: "This container",
              icon: "server",
              ready: true,
              startOpen: true,
              onOpen: () => {
                const next = containerPlacePath(scope.hostId, scope.name);
                if (next) openFolder(next, scope.name);
              },
              tree: {source: {kind: "container", name: scope.name, hostId: scope.hostId}, path: "/"},
            },
          ]
      : scope?.kind === "server"
        ? [serverRoot]
        : owner
          ? [serverRoot, ...machineRoots, ...containerRoots]
          : [serverRoot];
  const placeLabel = (filePath: string) => {
    const computer = parseComputerPlace(filePath);
    if (computer) return computerLabel(computer.id);
    const box = parseContainerPlace(filePath);
    if (box) return box.name;
    const guest = parseGuestPlace(filePath);
    if (guest) return machines.data?.find((m) => m.id === guest.id)?.name ?? "Virtual machine";
    return serverName;
  };
  const openLocation = (filePath: string) => {
    const parent = parseComputerPlace(filePath) || parseGuestPlace(filePath) || parseContainerPlace(filePath) ? filesParent(filePath) : folderOf(filePath);
    if (parent) openFolder(parent);
    else go(null);
  };
  const openShown = (f: FileEntry) => {
    if (isDir(f)) return openFolder(f.path, f.name);
    noteRecent(f.path, false);
    if (f.path.startsWith("/Trash/")) return setOpen(f);
    setPreview(f);
  };
  const shelfRow = (f: FileEntry) => ({
    key: f.path,
    name: f.name,
    sub: `${f.size != null ? bytes(f.size) : "–"} · ${placeLabel(f.path)}`,
    favorite: favSet.has(f.path),
    onOpenLocation: () => openLocation(f.path),
    onOpen: () => openShown(f),
    onFavorite: () => toggleFavorite(f.path),
  });
  const recentRows = recentSource.map(shelfRow);
  const favoriteRows = (favorites.data ?? [])
    .map((item) => (typeof item === "string" ? ({name: baseName(item) || item, path: item, type: "directory", modified: 0, operations: ["favorite"]} as FileEntry) : item))
    .filter((f) => {
      if (!stillHosted(f.path)) return false;
      if (scope?.kind === "computer") return f.path.startsWith(`::computer/${scope.id}/`);
      if (scope?.kind === "server") return !f.path.startsWith("::");
      return true;
    })
    .map(shelfRow);

  rowApi.current.activate = activate;
  rowApi.current.menu = () => {};
  rowApi.current.long = (f) => {
    if (!f.operations.length) return;
    haptic(15);
    setSelected((s) => new Set(s).add(f.path));
  };
  const showParent = searching;
  const trashEntry = (f: FileEntry) => {
    const boxed = parseContainerPlace(f.path);
    if (boxed) {
      if (boxed.path === "/") return;
      void (async () => {
        const ok = await confirm({
          title: `Move “${f.name}” to Trash?`,
          body: "It moves to /.Trash in this container. You can open that folder to get it back.",
          confirm: "Move to Trash",
          danger: true,
          icon: "trash",
        });
        if (!ok) return;
        try {
          await mutate("containers.trash", {name: boxed.name, path: boxed.path, ...(boxed.hostId !== "server" ? {hostId: boxed.hostId} : {})});
          toast("Moved to Trash");
          setOpen(null);
          setPreview((current) => (current?.path === f.path ? null : current));
        } catch (e) {
          toast(nice((e as Error).message), true);
        } finally {
          qc.invalidateQueries({queryKey: ["containers.files", boxed.hostId, boxed.name]});
        }
      })();
      return;
    }
    const computer = parseComputerPlace(f.path);
    if (!computer) {
      void trashItems([f.path]);
      return;
    }
    void (async () => {
      const ok = await confirm({
        title: `Move “${f.name}” to Trash?`,
        body: "You can restore them from Trash later.",
        confirm: "Move to Trash",
        danger: true,
        icon: "trash",
      });
      if (!ok) return;
      try {
        await mutate("swarm.files.trash", {id: computer.id, path: computer.rel ? `/Home/${computer.rel}` : "/Home"});
        toast("Moved to Trash");
        setOpen(null);
      } catch (e) {
        toast(nice((e as Error).message), true);
      } finally {
        qc.invalidateQueries({queryKey: ["swarm.files.list", computer.id]});
      }
    })();
  };
  const overflowFor = (f: FileEntry): MoreItem[] => {
    const can = (op: FileEntry["operations"][number]) => f.operations.includes(op);
    const computer = f.path.startsWith("::computer/");
    if (inTrash || f.path.startsWith("/Trash/")) {
      const trashed: MoreItem[] = [];
      if (can("restore")) trashed.push({id: "restore", label: "Restore"});
      if (can("delete")) trashed.push({id: "delete", label: "Delete forever"});
      return trashed;
    }
    const items: MoreItem[] = [];
    if (isDir(f) && (computer || can("writable"))) items.push({id: "new-folder", label: "New folder"});
    if (!isDir(f) && (computer || can("move"))) items.push({id: "cut", label: "Cut"});
    if (computer || can("trash")) items.push({id: "trash", label: "Move to Trash"});
    if (!computer && !isDir(f) && offersFile(f)) items.push({id: "download", label: "Download"});
    if (computer || can("rename")) items.push({id: "rename", label: "Rename"});
    if (isDir(f) && (computer || can("move"))) items.push({id: "move", label: "Move"});
    if (!computer && isDir(f) && f.path.startsWith("/") && !f.path.startsWith("/Trash")) items.push({id: "download-zip", label: "Download zip"});
    if (computer || can("favorite") || favSet.has(f.path)) items.push({id: "favorite", label: favSet.has(f.path) ? "Unfavorite" : "Favorite"});
    if (!computer && owner && isDir(f) && f.path.startsWith("/Home/") && (can("share") || shareMap.has(f.path)))
      items.push({id: "share", label: shareMap.has(f.path) ? "Shared on your LAN" : "Share on your home LAN"});
    return items;
  };
  const runMore = (id: string, f: FileEntry) => {
    if (id === "new-folder") setPrompt({kind: "folder", parent: f.path});
    else if (id === "cut" || id === "move") {
      setPicker({mode: "move", paths: [f.path]});
      rememberClip([f.path], true);
    } else if (id === "trash") trashEntry(f);
    else if (id === "rename") setPrompt({kind: "rename", entry: f});
    else if (id === "download" || id === "download-zip") download([f.path]);
    else if (id === "favorite") toggleFavorite(f.path);
    else if (id === "share") toggleShare(f);
    else if (id === "restore") void restore([f.path]);
    else if (id === "delete") void deleteForever([f.path]);
  };
  // In the list view the triangle opens a folder in place. Open puts that folder in the sheet, or in a new window on the desktop.
  const treeRows = !selecting && !searching && !inTrash && !!path && !path.startsWith("::");
  const renderRow = (f: FileEntry) =>
    treeRows && isDir(f) ? (
      <div key={f.path} className={`file-tree-row${openFolders.has(f.path) ? " open" : ""}`}>
        <FileRow
          f={f}
          selected={false}
          selecting={false}
          favorite={favSet.has(f.path)}
          shared={shareMap.has(f.path)}
          inTrash={false}
          showParent={showParent}
          activate={toggleFolder}
          onLong={onRowLong}
          onMenu={onRowMenu}
          onEnter={onRowEnter}
          expanded={openFolders.has(f.path)}
          onCopy={(file) => rememberClip([file.path])}
          onToServer={(file) => sendToServer([file.path])}
          moreItems={overflowFor(f)}
          onMoreItem={runMore}
          clipboard={!!latestClip}
          onPasteClipboard={(file) => latestClip && void pasteClip(latestClip, {kind: "server", folder: file.path})}
          onPasteBook={(file) => {
            setPasteDest({kind: "server", folder: file.path});
            setPasteBook(true);
          }}
        />
        {openFolders.has(f.path) && <TreeChildren source={{ kind: "server" }} path={f.path} depth={1} actions={treeActions} />}
      </div>
    ) : (
    <FileRow
      key={f.path}
      f={f}
      selected={selected.has(f.path)}
      selecting={selecting}
      favorite={favSet.has(f.path)}
      shared={shareMap.has(f.path)}
      inTrash={inTrash}
      showParent={showParent}
      activate={onRowActivate}
      onLong={onRowLong}
      onMenu={onRowMenu}
      onCopy={(file) => rememberClip([file.path])}
      onToServer={(file) => sendToServer([file.path])}
      moreItems={overflowFor(f)}
      onMoreItem={runMore}
      clipboard={!!latestClip}
      onPasteClipboard={(file) => latestClip && void pasteClip(latestClip, {kind: "server", folder: file.path})}
      onPasteBook={(file) => {
        setPasteDest({kind: "server", folder: file.path});
        setPasteBook(true);
      }}
    />
  );

  const onDragEnter = (e: React.DragEvent) => {
    if (!handleFileDragEnter(e, canUpload)) return;
    dragDepth.current++;
    setDropping(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    handleFileDragOver(e, canUpload);
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDropping(false);
  };
  const onDrop = async (e: React.DragEvent) => {
    const allowed = handleFileDrop(e, canUpload && !!uploadDir);
    dragDepth.current = 0;
    setDropping(false);
    if (!allowed || !uploadDir) return;
    const batch = await droppedItems(e.dataTransfer).catch((): UploadBatch => ({ files: [], dirs: [] }));
    if (batch.files.length || batch.dirs.length) upload(batch, uploadDir);
  };
  // Copy puts the file or folder in the clip book. A refusal is the toast.
  const rememberClip = (paths: string[], cut = false) => {
    const boxes = paths.map((item) => parseContainerPlace(item));
    const box = boxes[0];
    if (box && box.path !== "/" && boxes.every((item) => item && item.path !== "/" && item.hostId === box.hostId && item.name === box.name)) {
      const guest = boxes.map((item) => item!.path);
      mutate("clips.addFile", {
        scope: "container",
        id: box.hostId,
        container: box.name,
        ...(guest.length === 1 ? {path: guest[0]} : {paths: guest}),
        ...(cut ? {cut: true} : {}),
      })
        .then(() => {
          toast("Added to the clip book");
          qc.invalidateQueries({queryKey: ["clips.list"]});
        })
        .catch((err: Error) => toast(err.message, true));
      return true;
    }
    const places = paths.map((item) => parseComputerPlace(item));
    const head = places[0];
    const sameComputer = !!head && places.every((item) => item && item.rel && item.id === head.id);
    const input = sameComputer
      ? fileClipInput("swarm", head.id, places.map((item) => item!.rel), cut)
      : places.some(Boolean)
        ? null
        : fileClipInput("server", undefined, paths, cut);
    if (!input) return false;
    mutate("clips.addFile", input)
      .then(() => {
        toast("Added to the clip book");
        qc.invalidateQueries({ queryKey: ["clips.list"] });
      })
      .catch((err: Error) => toast(err.message, true));
    return true;
  };
  const pasteClip = async (clip: {id: string; name?: string; label?: string}, dest: PasteDest = pasteDest) => {
    setPasteBook(false);
    const input = pasteTransfer(
      {id: clip.id, name: (clip.label || clip.name || "File").trim()},
      dest,
      {computer: computerHere, container: containerHere ?? (scope?.kind === "container" && path === null ? {hostId: scope.hostId, name: scope.name, path: "/"} : null), folder: path, label: path ? placeLabel(path) : serverName},
    );
    if (!input) return;
    try {
      await mutate("transfers.start", input);
      void qc.invalidateQueries({queryKey: ["transfers.list"]});
      void qc.invalidateQueries({queryKey: ["toasts.list"]});
    } catch (e) {
      toast(nice((e as Error).message), true);
    }
  };
  const onClipKey = (e: React.KeyboardEvent) => {
    if (e.altKey || e.repeat || !(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key !== "c" && key !== "x") return;
    const target = e.target;
    if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable=true]")) return;
    const paths = selected.size ? [...selected] : open ? [open.path] : [];
    if (!paths.length || !rememberClip(paths, key === "x")) return;
    e.preventDefault();
  };

  return (
    <div
      className={`stagger files-root nu${scope ? " nu-embedded" : ""}`}
      onKeyDown={onClipKey}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onContextMenu={(e) => {
        // A row's own right-click has already been handled; this is empty space in the folder.
        if (e.defaultPrevented || !deskMode || inTrash || !path || !canQuickTransfer(path)) return;
        if ((e.target as HTMLElement).closest("input, textarea, [contenteditable=true]")) return;
        e.preventDefault();
        setBlankMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => (
          uploadDir && e.target.files && upload(e.target.files, uploadDir),
          (e.target.value = "")
        )}
      />
      <input
        ref={photoInput}
        type="file"
        accept="image/*,video/*"
        multiple
        hidden
        onChange={async (e) => {
          const picked = e.target.files ? [...e.target.files] : [];
          e.target.value = "";
          if (!picked.length) return;
          // Sync: upload only what isn't in Photos yet (same name or keep-both copy, and size).
          // The listing on screen is one page, so a big Photos folder is read in full first.
          let existing: FileEntry[];
          try {
            existing = await photosAlreadyThere(listing.data, () => query<Listing>("files.list", { path: PHOTOS, sortBy: "name", sortOrder: "ascending" }));
          } catch (err) {
            return toast(nice((err as Error).message), true);
          }
          const fresh = filterUnsyncedPhotos(picked, existing);
          const skipped = picked.length - fresh.length;
          if (!fresh.length) return toast(`All ${picked.length} already synced`);
          if (skipped) toast(`${fresh.length} new · ${skipped} already synced`);
          upload(fresh, PHOTOS);
        }}
      />
      <input
        ref={folderInput}
        type="file"
        multiple
        hidden
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        onChange={(e) => (
          uploadDir && e.target.files && upload(e.target.files, uploadDir),
          (e.target.value = "")
        )}
      />
      <h1 className="sr-only">{heading}</h1>
      <SearchField
        value={q}
        onChange={setQ}
        placeholder={path === null ? "Search all files" : `Search files`}
      />
      {(folderOpen || canMakeFolder || (canUpload && !searching && !selecting)) && (
        <div className="files-actions">
          {folderOpen && latestClip && (
            <button className="btn" onClick={() => void pasteClip(latestClip, {kind: "here"})}>
              Paste
            </button>
          )}
          {folderOpen && (
            <button
              className="btn"
              onClick={() => {
                setPasteDest({kind: "here"});
                setPasteBook(true);
              }}
            >
              Paste from Clip Book
            </button>
          )}
          {canUpload && !searching && !selecting && (
            <>
              {path === PHOTOS && (
                <button className="btn primary" onClick={() => photoInput.current?.click()} disabled={listing.isLoading}>
                  <Icon name="restart" size={18} />
                  Sync photos
                </button>
              )}
              <button className={`btn${path === PHOTOS ? "" : " primary"}`} onClick={() => fileInput.current?.click()}>
                <Icon name="upload" size={18} />
                {path === SERVER_FILES ? "Upload to Home" : "Upload"}
              </button>
              {canPickFolder && (
                <button className="btn" onClick={pickFolder}>
                  <Icon name="folder-share" size={18} />
                  Upload folder
                </button>
              )}
              {finePointer && <span className="drop-hint">or drop files here</span>}
            </>
          )}
          {canMakeFolder && makeFolderAt && (
            <button className="btn" onClick={() => setPrompt({kind: "folder", parent: makeFolderAt})}>
              <Icon name="folder-plus" size={18} />
              New folder
            </button>
          )}
        </div>
      )}

      <div className={`nu-body${pinned || scope ? " nu-solo" : ""}`}>
        {!scope && !pinned && <aside className="nu-side" aria-label="Places">
          <h3>Places</h3>
          <button type="button" className="nu-place" aria-current={path === null ? "page" : undefined} onClick={() => go(null)}>
            <span className="dot" />
            Files
          </button>
          <button type="button" className="nu-place" aria-current={onServer ? "page" : undefined} onClick={() => go(SERVER_FILES)}>
            <span className="dot" />
            {serverName}
          </button>
          {computerFiles.places.map((p) => (
            <button
              key={`${p.kind}:${p.id}`}
              type="button"
              className="nu-place"
              aria-current={p.kind === "guest" ? (guestHere?.id === p.id ? "page" : undefined) : computerHere?.id === p.id ? "page" : undefined}
              onClick={() => go(p.path)}
            >
              <span className="dot" />
              {p.name}
            </button>
          ))}
        </aside>}
        <div className="nu-main">
      {showFileTransferList({pinned, scope}) && <TransferJobs kinds={["file", "upload", "clip", "backup"]} backupScope="files" presentation="shelf" onOpenFolder={(folder) => go(folder)} />}
      {!pinned && <Shelf title="Favorites" empty={favorites.isLoading ? "Loading…" : "No favorites yet."} rows={favoriteRows} />}
      {!pinned && <Shelf title="Recent" empty={recentQuery.isLoading ? "Loading…" : "No recent files."} rows={recentRows} />}
      {machineRoot && (
        <>
          <FileRoots roots={fileRoots} actions={treeActions} />
          <div className="nu-status">
            {fileRoots.length} item{fileRoots.length === 1 ? "" : "s"}
          </div>
        </>
      )}

      {serverPlacesView && (
        <>
          <PlaceList places={servedPlaces} actions={treeActions} />
          {disk.data && (
            <Card className="storage-card">
              <CardHead
                title="Storage"
                extra={
                  <>
                    {bytes(diskAll(disk.data).available, 0)} free of{" "}
                    {bytes(diskAll(disk.data).total, 0)}
                  </>
                }
                style={{ marginBottom: 10 }}
              />
              <span className="progress" style={{ height: 8 }}>
                <i
                  style={{
                    width: `${used * 100}%`,
                    background:
                      used > 0.9
                        ? "var(--red)"
                        : used > 0.75
                          ? "var(--yellow)"
                          : "var(--accent-text)",
                  }}
                />
              </span>
              {(disk.data.drives ?? []).map((d) => (
                <button key={d.folder} type="button" className="storage-drive" onClick={() => openFolder(d.folder, d.name)}>
                  <Icon name="disk" size={16} />
                  <span className="name">{d.name}</span>
                  <span className="muted">
                    {bytes(d.available, 0)} free of {bytes(d.size, 0)}
                  </span>
                </button>
              ))}
            </Card>
          )}
          {(shares.data?.length ?? 0) > 0 && (
            <section>
              <div className="section-head">
                <h2>Shared on your network</h2>
              </div>
              <div
                className="glass group"
                style={{ "--inset": "74px" } as CSSProperties}
              >
                {shares.data!.map((s) => (
                  <button
                    key={s.path}
                    className="row"
                    onClick={() => setShareFor({ path: s.path, name: s.name })}
                  >
                    <span
                      className="file-icon"
                      style={
                        {
                          width: 44,
                          height: 44,
                          "--c": "#0ea5e9",
                        } as CSSProperties
                      }
                    >
                      <Icon name="folder-share" size={23} />
                    </span>
                    <span className="main">
                      <b>{s.name}</b>
                      <span className="mono">
                        {s.available === false
                          ? "Unavailable · this folder is gone"
                          : `smb://${boot.server?.host}/${s.sharename}`}
                      </span>
                    </span>
                    <Icon name="chevron" size={18} className="chev" />
                  </button>
                ))}
              </div>
            </section>
          )}
          <div className="nu-status">
            {servedPlaces.length} item{servedPlaces.length === 1 ? "" : "s"}
          </div>
        </>
      )}

      {guestHere && (
        <div className="glass empty">
          <b>Empty folder</b>
        </div>
      )}

      {computerHere && !computerBrowsable && (
        <div className="glass empty">
          <b>Empty folder</b>
        </div>
      )}

      {computerHere && computerBrowsable && (
        <ComputerFolder id={computerHere.id} rel={computerHere.rel} actions={treeActions} />
      )}

      {containerHere && (
        <TreeChildren source={{kind: "container", name: containerHere.name, hostId: containerHere.hostId}} path={containerHere.path} depth={0} actions={treeActions} />
      )}

      {(path !== null || searching) && !computerHere && !guestHere && !containerHere && !serverPlacesView && (
        <>
          {inTrash && (listing.data?.files.length ?? 0) > 0 && !selecting && (
            <button
              className="btn danger block"
              style={{ marginBottom: 12, minHeight: 46 }}
              onClick={emptyTrash}
            >
              <Icon name="trash" size={18} />
              Empty Trash
            </button>
          )}
          {fileProblem && (
            <div className="error" role="alert">
              <Icon name="alert" size={18} />
              {activeQ.error ? nice((activeQ.error as Error).message) : fileProblem}
            </div>
          )}
          {loading ? (
            <div className="glass group screen-list">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="row static">
                  <div
                    className="skeleton"
                    style={{ width: 44, height: 44, borderRadius: 12 }}
                  />
                  <div style={{ flex: 1 }}>
                    <div
                      className="skeleton"
                      style={{ width: "55%", height: 12, marginBottom: 8 }}
                    />
                    <div
                      className="skeleton"
                      style={{ width: "30%", height: 10 }}
                    />
                  </div>
                </div>
              ))}
            </div>
          ) : showEmpty ? (
            <div className="glass empty">
              <span className="big">
                <Icon
                  name={
                    searching
                      ? "search"
                      : inTrash
                        ? "trash"
                        : path === "::recents"
                          ? "history"
                          : path === "::favorites"
                            ? "star"
                            : "folder"
                  }
                  size={30}
                />
              </span>
              <b>
                {searching
                  ? "No matches"
                  : inTrash
                    ? "Trash is empty"
                    : path === "::recents"
                      ? "No recent files yet"
                      : path === "::favorites"
                        ? "No favorites yet"
                        : "This folder is empty"}
              </b>
              {uploadHint && <span>{uploadHint}</span>}
            </div>
          ) : items.length === 0 ? null : (
            <div
              className="glass group screen-list"
              style={
                { "--inset": selecting ? "110px" : "74px" } as CSSProperties
              }
            >
              {items.map((f) => renderRow(f))}
            </div>
          )}
          {showParent && searchMatchNote(found.files.length, found.truncated) ? (
            <p className="footer-note">{searchMatchNote(found.files.length, found.truncated)}</p>
          ) : null}
          {folderListing && listing.data?.hasMore ? (
            <button className="btn" style={{ marginTop: 12 }} onClick={() => setListLimit((n) => n + FILES_LIST_PAGE)}>
              Show more ({filesListMoreLeft(listing.data.totalFiles, listing.data.files.length).toLocaleString()} left)
            </button>
          ) : null}
        </>
      )}
        </div>
      </div>

      {createPortal(
        <>
          {dropping && uploadDir && (
            <div className="drop-zone" aria-hidden="true">
              <span>
                <Icon name="upload" size={34} />
                <b>Drop to upload</b>
                <small>to {titleOf(uploadDir)}</small>
              </span>
            </div>
          )}

          {/* Selection bar */}
          {selecting && (
            <div className="select-bar" onKeyDown={onClipKey}>
              <button
                className="sb-cancel"
                aria-label={`Cancel selection, ${selected.size} selected`}
                onClick={() => setSelected(new Set())}
              >
                <Icon name="close" size={18} stroke={2.2} />
                <span className="num">{selected.size}</span>
              </button>
              {inTrash ? (
                <>
                  <button onClick={() => restore([...selected])}>
                    <Icon name="restore" size={21} />
                    Restore
                  </button>
                  <button
                    className="danger"
                    onClick={() => deleteForever([...selected])}
                  >
                    <Icon name="trash" size={21} />
                    Delete
                  </button>
                </>
              ) : (
                <>
                  {offersDownload(
                    [...selected].map((p) => {
                      const hit = items.find((it) => it.path === p);
                      return { directory: !hit || isDir(hit) || !offersFile(hit) };
                    }),
                  ) && (
                    <button onClick={() => download([...selected])}>
                      <Icon name="download" size={21} />
                      Download
                    </button>
                  )}
                  <button
                    onClick={() =>
                      setPicker({ mode: "move", paths: [...selected] })
                    }
                  >
                    <Icon name="move" size={21} />
                    Move
                  </button>
                  {toServerOf([...selected]) && (
                    <button onClick={() => sendToServer([...selected])}>
                      <Icon name="server" size={21} />
                      To Server
                    </button>
                  )}
                  <button
                    onClick={() => rememberClip([...selected])}
                  >
                    <Icon name="copy" size={21} />
                    Copy
                  </button>
                  <button
                    className="danger"
                    onClick={() => trashItems([...selected])}
                  >
                    <Icon name="trash" size={21} />
                    Trash
                  </button>
                </>
              )}
            </div>
          )}

          {uploads.length > 0 && (
            <UploadPanel uploads={uploads} onClear={clearUploads} />
          )}
        </>,
        portalRoot,
      )}


      {preview && (
        <FileViewer
          files={items.some((file) => !isDir(file) && file.path === preview.path) ? items.filter((file) => !isDir(file)) : [preview]}
          index={Math.max(0, items.filter((file) => !isDir(file)).findIndex((file) => file.path === preview.path))}
          onClose={() => setPreview(null)}
          onDownload={(file) => download([file.path])}
          onChanged={() => {
            qc.invalidateQueries({ queryKey: ["files.list"] });
            qc.invalidateQueries({ queryKey: ["swarm.files.list"] });
          }}
          onFavorite={(file) => toggleFavorite(file.path)}
          isFavorite={(file) => favSet.has(file.path)}
          onCopyFile={(file) => rememberClip([file.path])}
          onCopyText={(text) => {
            void clipText(text, "desktop")
              .then(() => {
                qc.invalidateQueries({ queryKey: ["clips.list"] });
                toast("Added to the clip book");
              })
              .catch((e: Error) => toast(e.message, true));
          }}
          onClipRegion={(blob) => {
            void clipImage(blob)
              .then(() => {
                qc.invalidateQueries({ queryKey: ["clips.list"] });
                toast("Added to the clip book");
              })
              .catch((e: Error) => toast(e.message, true));
          }}
          onRename={(file) => setPrompt({ kind: "rename", entry: file })}
          onMove={(file) => {
            setPicker({ mode: "move", paths: [file.path] });
            rememberClip([file.path], true);
          }}
          onShare={(file) => {
            void (async () => {
              try {
                const computer = parseComputerPlace(file.path);
                let blob: Blob | null = null;
                if (computer) {
                  const res = await query<{ data?: string }>("swarm.files.read", { id: computer.id, path: computer.rel });
                  if (!res.data) throw new Error("That file has nothing to share");
                  blob = new Blob([Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0))], { type: file.type || "application/octet-stream" });
                } else if (typeof navigator.canShare === "function" && (file.size ?? 0) < 200e6) {
                  blob = await fetch(downloadUrl([file.path]), { credentials: "same-origin" }).then((r) => {
                    if (!r.ok) throw new Error("Couldn’t load the file");
                    return r.blob();
                  });
                }
                if (blob && typeof navigator.canShare === "function") {
                  const shared = new File([blob], file.name, { type: file.type === "directory" ? "application/zip" : file.type || blob.type });
                  if (navigator.canShare({ files: [shared] })) {
                    await navigator.share({ files: [shared], title: file.name });
                    return;
                  }
                }
                download([file.path]);
              } catch (e) {
                if ((e as Error).name !== "AbortError") toast((e as Error).message, true);
              }
            })();
          }}
          onQrShare={
            deskMode
              ? (file) => {
                  if (!canQuickTransfer(file.path)) return;
                  setTransfer({ kind: "download", path: file.path, name: file.name, size: file.size });
                }
              : undefined
          }
          onSelect={(file) => {
            setPreview(null);
            setSelected((current) => new Set(current).add(file.path));
          }}
          onTrash={(file) => trashEntry(file)}
        />
      )}
      <ClipPasteSheet open={pasteBook} onClose={() => setPasteBook(false)} onPaste={(clip) => void pasteClip(clip)} />

      {open && (
        <ItemSheet
          f={open}
          onView={() => (setOpen(null), setPreview(open))}
          inTrash={inTrash || open.path.startsWith("/Trash/")}
          favorite={favSet.has(open.path)}
          shared={shareMap.get(open.path)}
          canShare={owner}
          onClose={() => setOpen(null)}
          onSelect={() => (setOpen(null), rowApi.current.long(open))}
          onDownload={() => download([open.path])}
          onRename={() => setPrompt({ kind: "rename", entry: open })}
          onMove={() => setPicker({ mode: "move", paths: [open.path] })}
          onCopy={() => rememberClip([open.path])}
          onToServer={offeredToServer(open.path) ? () => sendToServer([open.path]) : undefined}
          onNewFolder={() => {
            setPrompt({kind: "folder", parent: open.path});
            setOpen(null);
          }}
          clipboard={!!latestClip}
          onPaste={() => latestClip && void pasteClip(latestClip, {kind: "server", folder: open.path})}
          onPasteBook={() => {
            setPasteDest({kind: "server", folder: open.path});
            setOpen(null);
            setPasteBook(true);
          }}
          onFavorite={() => toggleFavorite(open.path)}
          onShare={() => toggleShare(open)}
          onShareInfo={(s) => (setOpen(null), setShareFor({ path: s.path, name: s.name }))}
          quickTransfer={deskMode && canQuickTransfer(open.path)}
          onQrShare={() => (setOpen(null), setTransfer({ kind: "download", path: open.path, name: open.name, size: open.size }))}
          onQrUpload={() => (setOpen(null), setTransfer({ kind: "upload", path: open.path, name: open.name }))}
          onTrash={() => trashEntry(open)}
          onRestore={() => restore([open.path])}
          onDelete={() => deleteForever([open.path])}
        />
      )}

      {prompt && (
        <NamePrompt
          title={prompt.kind === "folder" ? "New folder" : "Rename"}
          initial={prompt.kind === "rename" ? prompt.entry!.name : "New folder"}
          submit={prompt.kind === "folder" ? "Create" : "Rename"}
          selectStem={prompt.kind === "rename" && !isDir(prompt.entry!)}
          requireChange={prompt.kind === "rename"}
          onClose={() => setPrompt(null)}
          onSubmit={async (name) => {
            if (prompt.kind === "folder") {
              const parent = prompt.parent ?? path;
              const computer = parent ? parseComputerPlace(parent) : null;
              const boxed = parent ? parseContainerPlace(parent) : null;
              if (boxed)
                await act(
                  "containers.mkdir",
                  {name: boxed.name, path: boxed.path === "/" ? `/${name}` : `${boxed.path}/${name}`, ...(boxed.hostId !== "server" ? {hostId: boxed.hostId} : {})},
                  "Folder created",
                );
              else if (computer)
                await act(
                  "swarm.files.mkdir",
                  {id: computer.id, path: computer.rel ? `${computer.rel}/${name}` : name},
                  "Folder created",
                );
              else if (parent && !parent.startsWith("::"))
                await act(
                  "files.createDirectory",
                  { path: `${parent}/${name}` },
                  "Folder created",
                );
            }
            else {
              const from = prompt.entry!.path;
              const computer = parseComputerPlace(from);
              const boxed = parseContainerPlace(from);
              if (boxed)
                await act(
                  "containers.rename",
                  {name: boxed.name, path: boxed.path, newName: name, ...(boxed.hostId !== "server" ? {hostId: boxed.hostId} : {})},
                  "Renamed",
                );
              else if (computer)
                await act(
                  "swarm.files.rename",
                  {id: computer.id, path: `/Home/${computer.rel}`, newName: name},
                  "Renamed",
                );
              else
                await act(
                  "files.rename",
                  { path: from, newName: name },
                  "Renamed",
                );
              setPreview((current) => (current?.path === from ? null : current));
              setOpen(null);
            }
            setPrompt(null);
          }}
        />
      )}

      {picker && (
        <FolderPicker
          mode={picker.mode}
          count={picker.paths.length}
          start={path && !inTrash && (path.startsWith("::computer/") || path.startsWith("::container/") || !path.startsWith("::")) ? path : "/Home"}
          places={[
            ...computerFiles.places.map((p) => ({path: p.path, name: p.name})),
            ...(scope?.kind === "container" ? [{path: containerPlacePath(scope.hostId, scope.name, "/") || "", name: scope.name}] : []),
            ...containerRoots.filter((root) => root.tree?.source.kind === "container").flatMap((root) => {
              const source = root.tree?.source;
              if (!source || source.kind !== "container") return [];
              const place = containerPlacePath(source.hostId, source.name, "/");
              return place ? [{path: place, name: root.name}] : [];
            }),
          ].filter((place) => place.path)}
          exclude={picker.paths}
          onClose={() => setPicker(null)}
          onPick={async (dir) => {
            const paths = picker.paths.filter((p) => {
              const fromParent = p.startsWith("::") ? filesParent(p) : parentOf(p);
              return !(fromParent === dir && picker.mode === "move");
            });
            if (picker.mode === "move")
              setPreview((current) => (current && paths.includes(current.path) ? null : current));
            setPicker(null);
            setSelected(new Set());
            setOpen(null);
            if (!paths.length) return;
            const name = pickerTitle(dir, computerFiles.places);
            await act("transfers.startFile", {name, mode: picker.mode, paths, to: dir});
          }}
        />
      )}

      {transfer && <QuickTransferSheet target={transfer} onClose={() => setTransfer(null)} />}
      {blankMenu && (
        <>
          <div className="qt-menu-scrim" onPointerDown={() => setBlankMenu(null)} onContextMenu={(e) => (e.preventDefault(), setBlankMenu(null))} />
          <div className="qt-menu glass" role="menu" style={{ left: Math.min(blankMenu.x, window.innerWidth - 240), top: Math.min(blankMenu.y, window.innerHeight - 60) }}>
            <button
              role="menuitem"
              onClick={() => {
                setBlankMenu(null);
                if (path) setTransfer({ kind: "upload", path, name: path.split("/").pop() || "Home" });
              }}
            >
              <Icon name="upload" size={18} />
              Upload here from a phone (QR code)
            </button>
          </div>
        </>
      )}
      {shareFor && (
        <ShareSheet
          path={shareFor.path}
          name={shareFor.name}
          host={boot.server?.host ?? ""}
          username={user.data?.sambaUsername}
          onClose={() => setShareFor(null)}
        />
      )}
      {slides.map((slide, i) => (
        <Sheet key={slide.id} open tall onClose={() => setSlides((cur) => cur.slice(0, i))} label={slide.name}>
          <SheetHeader title={slide.name} onClose={() => setSlides((cur) => cur.slice(0, i))} />
          <Files initialPath={slide.path} windowId={slide.id} scope={scope} pinned />
        </Sheet>
      ))}
    </div>
  );
}

// ---- long press -----------------------------------------------------------------------
function useLongPress(onLong: (f: FileEntry) => void, onMenu?: (f: FileEntry) => void) {
  const t = useRef<number>();
  const menu = useRef(onMenu);
  menu.current = onMenu;
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cb = useRef(onLong);
  cb.current = onLong;
  return (f: FileEntry) => ({
    onPointerDown: (e: React.PointerEvent) => {
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      window.clearTimeout(t.current);
      t.current = window.setTimeout(() => {
        fired.current = true;
        cb.current(f);
      }, 480);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (
        start.current &&
        Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) >
          10
      )
        window.clearTimeout(t.current);
    },
    onPointerUp: () => window.clearTimeout(t.current),
    onPointerCancel: () => window.clearTimeout(t.current),
    onClickCapture: (e: React.MouseEvent) => {
      if (fired.current) {
        e.stopPropagation();
        e.preventDefault();
        fired.current = false;
      }
    },
    // Right-click (or a long press the browser reports as one): this item's actions.
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      window.clearTimeout(t.current);
      if (menu.current && !fired.current) menu.current(f);
    },
  });
}

const FileRow = memo(function FileRow({
  f,
  selected,
  selecting,
  favorite,
  shared,
  inTrash,
  showParent,
  activate,
  onLong,
  onMenu,
  onEnter,
  expanded,
  onCopy,
  onToServer,
  clipboard,
  onPasteClipboard,
  onPasteBook,
  moreItems,
  onMoreItem,
}: {
  onEnter?: (f: FileEntry) => void;
  expanded?: boolean;
  onCopy?: (f: FileEntry) => void;
  onToServer?: (f: FileEntry) => void;
  clipboard?: boolean;
  onPasteClipboard?: (f: FileEntry) => void;
  onPasteBook?: (f: FileEntry) => void;
  moreItems: MoreItem[];
  onMoreItem: (id: string, f: FileEntry) => void;
  f: FileEntry;
  selected: boolean;
  selecting: boolean;
  favorite: boolean;
  shared: boolean;
  inTrash: boolean;
  showParent: boolean;
  activate: (f: FileEntry) => void;
  onLong: (f: FileEntry) => void;
  onMenu: (f: FileEntry) => void;
}) {
  const press = useLongPress(onLong, onMenu);
  const sub = isDir(f)
    ? f.modified
      ? `Folder · ${ago(f.modified)}`
      : "Folder"
    : `${bytes(f.size)} · ${ago(f.modified)}`;
  const canAct = (op: FileEntry["operations"][number]) => f.operations.includes(op);
  const showCopy = !selecting && !inTrash && !f.path.startsWith("/Trash/") && !!onCopy && (isDir(f) || canAct("copy"));
  const showToServer = !selecting && !inTrash && !f.path.startsWith("/Trash/") && !!onToServer && offeredToServer(f.path);
  const showPaste = !selecting && !inTrash && !f.path.startsWith("/Trash/") && isDir(f) && !!onPasteBook;
  const pinned = (showCopy ? 1 : 0) + (showToServer ? 1 : 0) + (showPaste ? 1 : 0) + (selecting ? 0 : 1);
  const {rowRef, nameRef, extra} = useExtraActions(pinned, moreItems.length);
  const shown = moreItems.slice(0, extra);
  const rest = moreItems.slice(extra);
  return (
    <div
      ref={rowRef}
      className={`row file-row${selected ? " sel" : ""}`}
      role="button"
      tabIndex={0}
      aria-pressed={selecting ? selected : undefined}
      onClick={() => activate(f)}
      onKeyDown={(e) => {
          if (!shouldActivateRowOnKey(e)) return;
          e.preventDefault();
          activate(f);
        }}
      {...press(f)}
    >
      {selecting && <Icon name={selected ? "checked" : "unchecked"} size={24} className={`check${selected ? " on" : ""}`} />}
      {onEnter && (
        <button
          type="button"
          className="file-tree-chev"
          aria-expanded={!!expanded}
          aria-label={expanded ? `Collapse ${f.name}` : `Expand ${f.name}`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            activate(f);
          }}
        >
          <Icon name="chevron" size={16} />
        </button>
      )}
      <FileIcon f={f} />
      <span className="main">
        <b ref={nameRef}>
          {f.name}
          {favorite && <Icon name="star-filled" size={13} className="fav" />}
          {shared && <Icon name="folder-share" size={14} className="shared" />}
        </b>
        <span>{showParent ? parentOf(f.path) : sub}</span>
      </span>
      {!selecting && (
        <span className="file-acts">
          {showToServer && onToServer && (
            <button
              type="button"
              className="ftree-go"
              aria-label={`To Server ${f.name}`}
              title="To Server"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onToServer(f);
              }}
            >
              <Icon name="server" size={16} />
            </button>
          )}
          {showCopy && onCopy && (
            <button
              type="button"
              className="ftree-go"
              aria-label={`Copy ${f.name}`}
              title="Copy"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onCopy(f);
              }}
            >
              <Icon name="copy" size={16} />
            </button>
          )}
          {shown.map((item) => (
            <button
              key={item.id}
              type="button"
              className="ftree-go"
              aria-label={`${item.label} ${f.name}`}
              title={item.label}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onMoreItem(item.id, f);
              }}
            >
              <Icon name={MORE_ICONS[item.id] ?? "dots"} size={16} />
            </button>
          ))}
          {showPaste && onPasteBook && (
            <PasteMenu
              name={f.name}
              clipboard={!!clipboard && !!onPasteClipboard}
              onClipboard={() => onPasteClipboard?.(f)}
              onClipBook={() => onPasteBook(f)}
            />
          )}
          {rest.length > 0 && <MoreMenu name={f.name} items={rest} onPick={(id) => onMoreItem(id, f)} />}
          <button
            type="button"
            className="ftree-go"
            aria-label={`Open ${f.name}`}
            title="Open"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              (onEnter ?? activate)(f);
            }}
          >
            <Icon name="open" size={16} />
          </button>
        </span>
      )}
    </div>
  );
});

// ---- item sheet with preview ---------------------------------------------------------------
function ItemSheet(p: {
  f: FileEntry;
  inTrash: boolean;
  favorite: boolean;
  shared?: SmbShare;
  canShare?: boolean;
  onClose: () => void;
  onSelect: () => void;
  onView?: () => void;
  onDownload: () => void;
  onRename: () => void;
  onMove: () => void;
  onCopy: () => void;
  onToServer?: () => void;
  onNewFolder?: () => void;
  clipboard?: boolean;
  onPaste?: () => void;
  onPasteBook?: () => void;
  onFavorite: () => void;
  onShare: () => void;
  onShareInfo: (s: SmbShare) => void;
  onTrash: () => void;
  onRestore: () => void;
  onDelete: () => void;
  quickTransfer?: boolean;
  onQrShare?: () => void;
  onQrUpload?: () => void;
}) {
  const desk = useDesktop();
  const { f } = p;
  const toast = useToast();
  const k = kindOf(f);
  const can = (op: FileEntry["operations"][number]) =>
    f.operations.includes(op);
  const shareOut = async () => {
    haptic(6);
    try {
      if (!isDir(f) && navigator.canShare && (f.size ?? 0) < 200e6) {
        const blob = await fetch(downloadUrl([f.path]), {
          credentials: "same-origin",
        }).then((r) => {
          if (!r.ok) throw new Error("Couldn’t load the file");
          return r.blob();
        });
        const file = new File([blob], f.name, {
          type: f.type === "directory" ? "application/zip" : f.type,
        });
        if (navigator.canShare({ files: [file] }))
          return void (await navigator.share({ files: [file], title: f.name }));
      }
      p.onDownload();
    } catch (e) {
      if ((e as Error).name !== "AbortError") toast((e as Error).message, true);
    }
  };
  type A = {
    id: string;
    label: string;
    icon: IconName;
    onClick: () => void;
    show: boolean;
    danger?: boolean;
  };
  const actions: A[] = p.inTrash
    ? [
        {
          id: "restore",
          label: "Restore",
          icon: "restore",
          onClick: p.onRestore,
          show: true,
        },
        {
          id: "delete",
          label: "Delete",
          icon: "trash",
          onClick: p.onDelete,
          show: true,
          danger: true,
        },
      ]
    : [
        {
          id: "download-zip",
          label: "Download zip",
          icon: "download",
          onClick: p.onDownload,
          show: isDir(f),
        },
        {
          id: "new-folder",
          label: "New folder",
          icon: "folder-plus",
          onClick: () => p.onNewFolder?.(),
          show: isDir(f) && can("writable") && !!p.onNewFolder,
        },
        {
          id: "share-out",
          label: "Share",
          icon: "share",
          onClick: shareOut,
          show: !isDir(f),
        },
        {
          id: "download",
          label: "Download",
          icon: "download",
          onClick: p.onDownload,
          show: offersFile(f),
        },
        {
          id: "qr-share",
          label: "Share via QR code",
          icon: "share",
          onClick: () => p.onQrShare?.(),
          show: !!p.quickTransfer && !isDir(f) && (offersFile(f) || f.path.startsWith("::computer/")),
        },
        {
          id: "qr-upload",
          label: "Upload from phone",
          icon: "upload",
          onClick: () => p.onQrUpload?.(),
          show: !!p.quickTransfer && isDir(f) && can("writable"),
        },
        {
          id: "select",
          label: "Select",
          icon: "checked",
          onClick: p.onSelect,
          show: f.operations.length > 0,
        },
        {
          id: "rename",
          label: "Rename",
          icon: "pencil",
          onClick: p.onRename,
          show: can("rename"),
        },
        {
          id: "move",
          label: "Move",
          icon: "move",
          onClick: p.onMove,
          show: can("move"),
        },
        {
          id: "to-server",
          label: "To Server",
          icon: "server",
          onClick: () => p.onToServer?.(),
          show: !!p.onToServer && offeredToServer(f.path),
        },
        {
          id: "copy",
          label: "Copy",
          icon: "copy",
          onClick: p.onCopy,
          show: can("copy"),
        },
        {
          id: "fav",
          label: p.favorite ? "Unfavorite" : "Favorite",
          icon: p.favorite ? "star-filled" : "star",
          onClick: p.onFavorite,
          show: can("favorite") || p.favorite,
        },
        {
          id: "smb",
          label: p.shared ? "Unshare" : "Network share",
          icon: "folder-share",
          onClick: p.onShare,
          show: !!p.canShare && isDir(f) && (can("share") || !!p.shared),
        },
        {
          id: "desk",
          label: "Add to desktop",
          icon: "plus",
          onClick: () => {
            desk?.addIcon(`folder:${f.path}`);
            toast(`${f.name} added to the desktop`);
          },
          show: !!desk && isDir(f),
        },
      ];
  const shown = actionsForItems(
    actions.filter((a) => a.show),
    [{ directory: isDir(f) }],
  );
  return (
    <Sheet open onClose={p.onClose} label={f.name}>
      <SheetHeader
        icon={<FileIcon f={f} size={52} />}
        title={f.name}
        subtitle={isDir(f) ? "Folder" : `${bytes(f.size)} · ${ago(f.modified)}`}
        onClose={p.onClose}
      />
      {!p.inTrash && offersFile(f) && <Preview f={f} kind={k} />}
      {!isDir(f) && !p.inTrash && p.onView && (
        <div className="primary-row">
          <button className="btn primary" onClick={p.onView}>
            <Icon name="eye" size={20} />
            Open
          </button>
        </div>
      )}
      {isDir(f) && !p.inTrash && (p.onPaste || p.onPasteBook) && (
        <div className="primary-row">
          {p.clipboard && p.onPaste && (
            <button className="btn" onClick={p.onPaste}>
              <Icon name="clipboard" size={20} />
              Paste
            </button>
          )}
          {p.onPasteBook && (
            <button className="btn" onClick={p.onPasteBook}>
              <Icon name="clipboard" size={20} />
              Paste from Clip Book
            </button>
          )}
        </div>
      )}
      {p.canShare && p.shared && (
        <button
          className="glass card press share-chip"
          onClick={() => p.onShareInfo(p.shared!)}
        >
          <Icon name="folder-share" size={20} />
          <span>
            Shared as <b>{p.shared.sharename}</b> on your home LAN
          </span>
          <Icon name="chevron" size={16} className="muted" />
        </button>
      )}
      <div
        className="actions"
        style={{
          gridTemplateColumns: `repeat(${Math.min(4, shown.length)}, minmax(0, 1fr))`,
        }}
      >
        {shown.map((a) => (
          <button
            key={a.id}
            className={`action${a.danger ? " danger-action" : ""}`}
            onClick={a.onClick}
          >
            <Icon name={a.icon} size={22} />
            {a.label}
          </button>
        ))}
      </div>
      <div className="kv glass group" style={{ borderRadius: 18 }}>
        <div className="row static">
          <span className="k">Where</span>
          <span className="v">{parentOf(f.path)}</span>
        </div>
        {!isDir(f) && (
          <div className="row static">
            <span className="k">Kind</span>
            <span className="v">{fileKindLabel(f)}</span>
          </div>
        )}
        {f.modified ? (
          <div className="row static">
            <span className="k">Modified</span>
            <span className="v">
              {new Date(f.modified).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </span>
          </div>
        ) : null}
      </div>
      {!p.inTrash && can("trash") && (
        <button className="btn danger block" onClick={p.onTrash}>
          <Icon name="trash" size={19} />
          Move to Trash
        </button>
      )}
    </Sheet>
  );
}

function Preview({ f, kind }: { f: FileEntry; kind: Kind }) {
  const [text, setText] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (kind !== "text" || (f.size ?? 0) > 512_000) return;
    fetch(viewUrl(f.path), { credentials: "same-origin" })
      .then((r) => (r.ok ? r.text() : Promise.reject()))
      .then(setText, () => setText(null));
  }, [f.path, f.size, kind]);
  let body: ReactNode = null;
  if (kind === "image")
    body = (
      <button
        className="preview-img"
        onClick={() => setFull(true)}
        aria-label="View full screen"
      >
        <img src={viewUrl(f.path)} alt={f.name} />
      </button>
    );
  else if (kind === "video")
    body = (
      <video
        className="preview-media"
        src={viewUrl(f.path)}
        controls
        playsInline
        preload="metadata"
      />
    );
  else if (kind === "audio")
    body = (
      <audio
        className="preview-audio"
        src={viewUrl(f.path)}
        controls
        preload="metadata"
      />
    );
  else if (kind === "pdf")
    body = (
      <iframe
        className="preview-pdf"
        title={f.name}
        src={viewUrl(f.path)}
        sandbox=""
      />
    );
  else if (kind === "text" && text !== null)
    body = <pre className="preview-text">{text.slice(0, 20_000)}</pre>;
  if (!body) return null;
  return (
    <>
      <div className="preview">{body}</div>
      {full && (
        <Sheet open onClose={() => setFull(false)} label={f.name} tall>
          <SheetHeader title={f.name} onClose={() => setFull(false)} />
          <div className="zoom-view">
            <img src={viewUrl(f.path)} alt={f.name} />
          </div>
        </Sheet>
      )}
    </>
  );
}

// ---- name prompt -----------------------------------------------------------------------------
function NamePrompt({
  title,
  initial,
  submit,
  selectStem,
  requireChange,
  onClose,
  onSubmit,
}: {
  title: string;
  initial: string;
  submit: string;
  selectStem?: boolean;
  requireChange?: boolean;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, selectStem && dot > 0 ? dot : initial.length);
  }, [initial, selectStem]);
  const canSubmit = canSubmitNamePrompt({ name, initial, requireChange, busy });
  return (
    <Sheet open onClose={onClose} label={title}>
      <SheetHeader title={title} onClose={onClose} />
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!canSubmit) return;
          setBusy(true);
          await onSubmit(name.trim()).catch(() => {});
          setBusy(false);
        }}
      >
        <div className="field">
          <label htmlFor="fname" className="sr-only">
            Name
          </label>
          <input
            id="fname"
            ref={ref}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>
        <button
          className="btn primary block"
          disabled={!canSubmit}
        >
          {busy && <span className="spinner" />}
          {submit}
        </button>
      </form>
    </Sheet>
  );
}

// ---- folder picker (move / copy) ---------------------------------------------------------------------
function FolderPicker({
  mode,
  count,
  start,
  places,
  exclude,
  onClose,
  onPick,
}: {
  mode: "move" | "copy";
  count: number;
  start: string;
  places: {path: string; name: string}[];
  exclude: string[];
  onClose: () => void;
  onPick: (dir: string) => Promise<void>;
}) {
  const [dir, setDir] = useState(start);
  const [busy, setBusy] = useState(false);
  const here = parseComputerPlace(dir);
  const boxed = parseContainerPlace(dir);
  const listing = useListing(here || boxed ? null : dir, "name");
  const computerList = useQuery({
    queryKey: ["swarm.files.list", here?.id ?? "", here?.rel ?? ""],
    queryFn: () => query<{entries: {name: string; dir: boolean}[]}>("swarm.files.list", {id: here?.id, path: here?.rel ?? ""}),
    enabled: !!here,
  });
  const containerList = useQuery({
    queryKey: ["containers.files", boxed?.hostId ?? "", boxed?.name ?? "", boxed?.path ?? "/"],
    queryFn: () => query<{entries: {name: string; type: string}[]}>("containers.files", {
      name: boxed?.name,
      path: boxed?.path || "/",
      ...(boxed && boxed.hostId !== "server" ? {hostId: boxed.hostId} : {}),
    }),
    enabled: !!boxed,
  });
  const serverFolders = (listing.data?.files ?? [])
    .filter((f) => isDir(f) && !exclude.includes(f.path))
    .map((f) => ({path: f.path, name: f.name}));
  const computerFolders = (computerList.data?.entries ?? []).flatMap((entry) => {
    if (!entry.dir || !here) return [];
    const next = computerPlacePath(here.id, here.rel ? `${here.rel}/${entry.name}` : entry.name);
    if (!next || exclude.includes(next)) return [];
    return [{path: next, name: entry.name}];
  });
  const containerFolders = (containerList.data?.entries ?? []).flatMap((entry) => {
    if (entry.type !== "folder" || !boxed) return [];
    const guest = boxed.path === "/" ? `/${entry.name}` : `${boxed.path}/${entry.name}`;
    const next = containerPlacePath(boxed.hostId, boxed.name, guest);
    if (!next || exclude.includes(next)) return [];
    return [{path: next, name: entry.name}];
  });
  const folders = boxed ? containerFolders : here ? computerFolders : serverFolders;
  const loading = boxed ? containerList.isLoading : here ? computerList.isLoading : listing.isLoading;
  const failed = boxed ? containerList.error : here ? computerList.error : listing.error;
  const blocked = exclude.some((p) => dir === p || dir.startsWith(`${p}/`));
  const upTo = boxed || here ? filesParent(dir) : dir.split("/").filter(Boolean).length > 1 ? parentOf(dir) : null;
  const roots = [
    ...folderPickerRoots().map((path) => ({path, name: titleOf(path)})),
    ...places.filter((place) => isServedFilePlace(place.path)),
  ];
  return (
    <Sheet
      open
      onClose={onClose}
      label={mode === "move" ? "Move to" : "Copy to"}
      tall
    >
      <SheetHeader
        title={`${mode === "move" ? "Move" : "Copy"} ${count === 1 ? "1 item" : `${count} items`}`}
        subtitle={`to ${pickerTitle(dir, places)}`}
        onClose={onClose}
      />
      <div className="chips" style={{ marginBottom: 10 }}>
        {roots.map((r) => (
          <button
            key={r.path}
            className={`chip${dir === r.path || dir.startsWith(`${r.path}/`) ? " on" : ""}`}
            aria-pressed={dir === r.path || dir.startsWith(`${r.path}/`)}
            onClick={() => setDir(r.path)}
          >
            {r.name}
          </button>
        ))}
      </div>
      <div
        style={{
          flex: 1,
          overflowY: "auto",
          margin: "0 -20px",
          padding: "0 20px",
        }}
      >
        <div
          className="glass group"
          style={{ borderRadius: 18, "--inset": "62px" } as CSSProperties}
        >
          {upTo && (
            <button
              className="row"
              style={{ minHeight: 54 }}
              onClick={() => setDir(upTo)}
            >
              <span
                className="row-ico"
                style={{ "--c": "#71717a" } as CSSProperties}
              >
                <Icon name="back" size={18} />
              </span>
              <span className="main">
                <b style={{ fontWeight: 550 }}>{pickerTitle(upTo, places)}</b>
              </span>
            </button>
          )}
          {loading && (
            <div className="row static">
              <span className="spinner" role="status" aria-label="Loading" />
            </div>
          )}
          {folders.map((f) => (
            <button
              key={f.path}
              className="row"
              style={{ minHeight: 54 }}
              onClick={() => setDir(f.path)}
            >
              <span
                className="row-ico"
                style={{ "--c": "#3b82f6" } as CSSProperties}
              >
                <Icon name="folder-filled" size={18} />
              </span>
              <span className="main">
                <b style={{ fontWeight: 550 }}>{f.name}</b>
              </span>
              <Icon name="chevron" size={18} className="chev" />
            </button>
          ))}
          {!loading && folders.length === 0 && (
            <div className="row static muted">No folders here</div>
          )}
        </div>
      </div>
      <button
        className="btn primary block"
        style={{ marginTop: 14 }}
        disabled={busy || blocked || !!failed}
        onClick={async () => {
          setBusy(true);
          await onPick(dir);
          setBusy(false);
        }}
      >
        {busy && <span className="spinner" />}
        {mode === "move" ? "Move here" : "Copy here"}
      </button>
    </Sheet>
  );
}

// ---- uploads panel ------------------------------------------------------------------------------
function UploadPanel({
  uploads,
  onClear,
}: {
  uploads: Upload[];
  onClear: () => void;
}) {
  const active = uploads.filter((u) => u.state === "uploading");
  const total = uploads.reduce((t, u) => t + u.total, 0);
  const loaded = uploads.reduce((t, u) => t + u.loaded, 0);
  const failed = uploads.filter((u) => u.state === "error").length;
  return (
    <div className="upload-panel glass" role="status" aria-live="polite">
      <span
        className="file-icon"
        style={
          {
            width: 40,
            height: 40,
            "--c": active.length
              ? "var(--accent)"
              : failed
                ? "var(--red)"
                : "var(--green)",
          } as CSSProperties
        }
      >
        {active.length ? (
          <span className="spinner" />
        ) : (
          <Icon name={failed ? "alert" : "check"} size={20} />
        )}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <b style={{ display: "block", fontSize: 14, fontWeight: 620 }}>
          {active.length
            ? `Uploading ${active.length} of ${uploads.length}`
            : failed
              ? `${failed} upload${failed > 1 ? "s" : ""} failed`
              : "Upload complete"}
        </b>
        <span className="progress" style={{ display: "block", marginTop: 7 }}>
          <i style={{ width: `${total ? (loaded / total) * 100 : 100}%` }} />
        </span>
        <span
          className="muted num"
          style={{ fontSize: 12, marginTop: 4, display: "block" }}
        >
          {bytes(loaded)} of {bytes(total)}
        </span>
      </span>
      {!active.length && (
        <button className="icon-btn" aria-label="Dismiss" onClick={onClear}>
          <Icon name="close" size={16} />
        </button>
      )}
    </div>
  );
}

// ---- SMB share info ----------------------------------------------------------------------------------
// Share a folder on your home LAN (Samba), or see and change how it's shared. Other computers open
// it at smb://<server>/<name>; with a password, they sign in with your server account's user name
// and your share password.
/** Module-level radio choice so re-renders keep focus on the active access option. */
function ShareAccessChoice({
  name,
  on,
  title,
  note,
  onPick,
  disabled,
}: {
  name: string;
  on: boolean;
  title: string;
  note: string;
  onPick: () => void;
  disabled?: boolean;
}) {
  return (
    <label style={{ display: "flex", gap: 10, alignItems: "flex-start", padding: "8px 2px", fontSize: 14.5, opacity: disabled ? 0.55 : 1 }}>
      <input type="radio" name={name} checked={on} disabled={disabled} onChange={onPick} />
      <span>
        {title}
        <small className="muted" style={{ display: "block" }}>{note}</small>
      </span>
    </label>
  );
}

export function ShareSheet({
  path,
  name,
  host,
  username,
  onClose,
}: {
  path: string;
  name: string;
  host: string;
  username?: string;
  onClose: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const accessRadioName = useId();
  const shares = useQuery({ queryKey: ["files.shares"], queryFn: () => query<SmbShare[]>("files.shares") });
  const options = useQuery({
    queryKey: ["files.shareOptions"],
    queryFn: () =>
      query<{ noPassword: boolean; samba?: { ok: boolean; problem?: "missing" | "mismatch"; command?: string; versions?: Record<string, string | null> } }>("files.shareOptions"),
    retry: false,
    // Waiting for the one-time Samba fix: notice as soon as it's done.
    refetchInterval: (q) => (q.state.data?.samba && !q.state.data.samba.ok ? 3000 : false),
  });
  const samba = options.data?.samba;
  const share = shares.data?.find((s) => s.path === path) ?? null;
  const [needPassword, setNeedPassword] = useState(true);
  const [readOnly, setReadOnly] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [changing, setChanging] = useState(false);
  const [newPw, setNewPw] = useState("");
  const pw = useQuery({
    queryKey: ["files.sharePassword"],
    queryFn: () => query<string>("files.sharePassword"),
    enabled: reveal,
    retry: false,
  });
  const run = useMutation({
    mutationFn: (a: { path: string; input: unknown; done: string }) => mutate(a.path, a.input).then(() => a.done),
    onSuccess: (done) => {
      toast(done);
      qc.invalidateQueries({ queryKey: ["files.shares"] });
      qc.invalidateQueries({ queryKey: ["files.sharePassword"] });
    },
    onError: (e) => toast((e as Error).message, true),
  });
  const copy = async (v: string, what: string) => {
    if (await copyText(v)) toast(`${what} copied`);
    else toast(v);
  };
  const noPasswordOk = options.data?.noPassword === true;
  const passwordChoices = (current: boolean, pick: (v: boolean) => void) => (
    <div className="glass card" style={{ borderRadius: 18, marginBottom: 12 }}>
      <b style={{ fontSize: 14 }}>Who can open it</b>
      <ShareAccessChoice name={accessRadioName} on={current} title="Password needed" note={`Sign in as ${username ?? "your server user"} with your share password.`} onPick={() => pick(true)} />
      <ShareAccessChoice
        name={accessRadioName}
        on={!current}
        title="No password"
        note={noPasswordOk ? "Anyone on your home LAN can open it. Writes are not saved as you. Only for folders you don’t mind anyone at home seeing." : "Needs the installer to run once more on this server."}
        onPick={() => pick(false)}
        disabled={!noPasswordOk}
      />
    </div>
  );
  const readOnlyToggle = (current: boolean, set: (v: boolean) => void) => (
    <label className="glass card" style={{ display: "flex", gap: 10, alignItems: "center", borderRadius: 18, marginBottom: 12, fontSize: 14.5 }}>
      <input type="checkbox" checked={current} onChange={(e) => set(e.target.checked)} />
      <span>
        Read only
        <small className="muted" style={{ display: "block" }}>Other computers can open and copy files, but not change or delete them.</small>
      </span>
    </label>
  );
  const rows: [string, string, string][] = share
    ? [
        ["Mac / Linux / iPhone", `smb://${host}/${share.sharename}`, "Address"],
        ["Windows", `\\\\${host}\\${share.sharename}`, "Address"],
      ]
    : [];
  return (
    <Sheet open onClose={onClose} label="Network share">
      <SheetHeader
        icon={
          <span className="file-icon" style={{ width: 52, height: 52, "--c": "#0ea5e9" } as CSSProperties}>
            <Icon name="folder-share" size={28} />
          </span>
        }
        title={share?.name ?? name}
        subtitle={
          share
            ? share.available === false
              ? "This folder is no longer there"
              : "Shared on your home LAN"
            : "Share this folder with computers on your home LAN"
        }
        onClose={onClose}
      />
      {samba && !samba.ok && (
        <div className="glass card" style={{ borderRadius: 18, marginBottom: 12 }}>
          <b style={{ fontSize: 14.5, display: "block", marginBottom: 4 }}>
            {samba.problem === "missing" ? "Samba needs installing first" : "Samba needs a system update first"}
          </b>
          <p className="prose" style={{ margin: "0 0 10px", fontSize: 14 }}>
            {samba.problem === "missing"
              ? "Network shares use Samba, which isn’t installed on this server yet."
              : `Samba (${samba.versions?.samba}) and its libraries (${samba.versions?.smbclient}) are different versions, after a partial update. Updating the system once brings them back in step.`}{" "}
            Run this in a terminal on the server; it asks for your password itself.
          </p>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", userSelect: "all", fontSize: 12.5, padding: 10, borderRadius: 10, background: "rgba(0,0,0,.25)", margin: "0 0 10px" }}>{samba.command}</pre>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" onClick={() => (onClose(), openTerminalWith(samba.command!))}>
              <Icon name="terminal" size={17} /> Open Terminal
            </button>
            <button className="btn ghost" onClick={() => copy(samba.command!, "Command")}>
              Copy
            </button>
          </div>
          <p className="muted" style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "10px 0 0" }}>
            <span className="spinner" /> This updates by itself once it’s done.
          </p>
        </div>
      )}
      {shares.isLoading ? (
        <p className="muted">Loading…</p>
      ) : !share ? (
        <>
          {passwordChoices(needPassword, setNeedPassword)}
          {readOnlyToggle(readOnly, setReadOnly)}
          <button
            className="btn primary"
            style={{ width: "100%" }}
            disabled={run.isPending || (!!samba && !samba.ok)}
            onClick={() => run.mutate({ path: "files.addShare", input: { path, password: needPassword, readOnly }, done: "Shared on your network" })}
          >
            {run.isPending ? <span className="spinner" /> : <Icon name="folder-share" size={18} />} Share on network
          </button>
        </>
      ) : (
        <>
          <div className="kv glass group" style={{ borderRadius: 18, marginTop: 0 }}>
            {rows.map(([k, v, what]) => (
              <button key={k} className="row" style={{ minHeight: 56 }} onClick={() => copy(v, what)}>
                <span className="k">{k}</span>
                <span className="v mono" style={{ fontSize: 12.5 }}>{v}</span>
              </button>
            ))}
            {share.password && username && (
              <button className="row" style={{ minHeight: 56 }} onClick={() => copy(username, "Username")}>
                <span className="k">Username</span>
                <span className="v mono">{username}</span>
              </button>
            )}
            {share.password && (
              <button
                className="row"
                style={{ minHeight: 56 }}
                onClick={() => {
                  const action = sharePasswordAction({ data: pw.data, reveal, isFetching: pw.isFetching });
                  if (action === "copy") copy(pw.data!, "Password");
                  else if (action === "refetch") void pw.refetch();
                  else if (action === "reveal") setReveal(true);
                }}
              >
                <span className="k">Password</span>
                <span
                  className={!pw.data && pw.error && !pw.isFetching ? "v" : "v mono"}
                  style={{ fontSize: 12.5, ...(!pw.data && pw.error && !pw.isFetching ? { color: "var(--red-text)" } : {}) }}
                >
                  {sharePasswordLabel({ data: pw.data, isFetching: pw.isFetching, error: pw.error })}
                </span>
              </button>
            )}
          </div>
          <p className="footer-note" style={{ textAlign: "left", margin: "0 4px 14px" }}>
            Tap any line to copy it. On iPhone, open Files → ⋯ → Connect to Server.
          </p>
          {passwordChoices(share.password, (v) => v !== share.password && run.mutate({ path: "files.updateShare", input: { path, password: v }, done: v ? "Now needs a password" : "Open to your network without a password" }))}
          {readOnlyToggle(share.readOnly, (v) => run.mutate({ path: "files.updateShare", input: { path, readOnly: v }, done: v ? "Now read only" : "Can be changed from other computers" }))}
          {share.password && (
            <div className="glass card" style={{ borderRadius: 18, marginBottom: 12 }}>
              {!changing ? (
                <button className="btn ghost" onClick={() => setChanging(true)}>
                  <Icon name="key" size={17} /> Choose your own share password
                </button>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    run.mutate({ path: "files.setSharePassword", input: { password: newPw }, done: "Share password changed" }, { onSuccess: () => (setChanging(false), setNewPw(""), setReveal(true)) });
                  }}
                >
                  <div className="field">
                    <input type="password" autoComplete="new-password" placeholder="At least 8 characters" value={newPw} onChange={(e) => setNewPw(e.target.value)} aria-label="New share password" />
                  </div>
                  <small className="muted" style={{ display: "block", margin: "6px 2px 10px" }}>It’s for every folder you share with a password. Computers that saved the old one will ask again.</small>
                  <button className="btn primary" disabled={newPw.length < 8 || run.isPending}>Save password</button>
                </form>
              )}
            </div>
          )}
          <button
            className="btn danger"
            style={{ width: "100%" }}
            disabled={run.isPending}
            onClick={async () => {
              if (await confirm({ title: `Stop sharing “${share.name}”?`, body: "Computers on your network will no longer see this folder. Its files stay where they are.", confirm: "Stop sharing" }))
                run.mutate({ path: "files.removeShare", input: { path }, done: "No longer shared" }, { onSuccess: onClose });
            }}
          >
            Stop sharing
          </button>
        </>
      )}
    </Sheet>
  );
}

