import { posix, win32 } from "node:path";
import {
  collectWorkspaceFile,
  registerWorkspaceFileProvider,
  type WorkspaceFileSystem,
} from "@99percentpeople/pi-workspace-files";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RemoteAdapter, RemoteWorkspace } from "../adapters/index.ts";

export interface RemoteWorkspaceFileConnection {
  adapter: RemoteAdapter;
  workspace: RemoteWorkspace;
}

function createRemoteWorkspaceFiles(
  connection: RemoteWorkspaceFileConnection,
  localCwd: string,
): WorkspaceFileSystem {
  const { adapter, workspace } = connection;
  const api = workspace.platform === "windows" ? win32 : posix;
  const toolPath = (path: string): string => adapter.toToolPath(path, workspace);

  return {
    // The remote cwd anchors relative paths; access is governed by the remote account.
    resolvePath: (path) => api.resolve(adapter.mapCwd(path, localCwd, workspace)),
    extname: (path) => api.extname(path),
    dirname: (path) => api.dirname(path),
    exists: (path, options) =>
      adapter.fileExists(toolPath(path), options?.signal),
    readFile: (path, options) =>
      adapter.readFile(toolPath(path), options?.signal),
    mkdir: (path, options) =>
      adapter.mkdir(toolPath(path), options?.signal),
    async writeFile(path, content, options) {
      const bytes = await collectWorkspaceFile(content, options);
      await adapter.writeFile(toolPath(path), bytes, options?.signal);
    },
  };
}

export function registerRemoteWorkspaceFiles(
  pi: ExtensionAPI,
  getConnection: () => RemoteWorkspaceFileConnection | string | undefined,
): void {
  registerWorkspaceFileProvider(
    pi,
    "@99percentpeople/pi-ssh-remote",
    ({ cwd }) => {
      const connection = getConnection();
      // Claim the provider even while unavailable. Declining a claim gives
      // consumers a writable local filesystem during a failed connection.
      if (typeof connection === "string") {
        const unavailable = (): never => { throw new Error(connection); };
        return {
          resolvePath: unavailable, extname: unavailable, dirname: unavailable,
          exists: unavailable, readFile: unavailable, mkdir: unavailable, writeFile: unavailable,
        };
      }
      return connection ? createRemoteWorkspaceFiles(connection, cwd) : undefined;
    },
  );
}
