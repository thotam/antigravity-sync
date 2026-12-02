// SyncController — Read/write Antigravity IDE config files
// Only supports Antigravity IDE 2.0+

import { createWriteStream } from "fs";
import { readFile, readdir, mkdir, writeFile, unlink, open } from "fs/promises";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import {
    Extension,
    ExtensionContext,
    Uri,
    commands,
    extensions,
    window,
    workspace,
} from "vscode";
import { IProfile, ISyncItem } from "../models/interfaces";
import Logger from "./logger";

export default class SyncController {
    context: ExtensionContext;
    logger: Logger;

    private constructor(logger: Logger, context: ExtensionContext) {
        this.logger = logger;
        this.context = context;
    }

    /** Initialize controller — find settings.json & keybindings.json */
    public static async initialize(
        logger: Logger,
        context: ExtensionContext
    ): Promise<SyncController | undefined> {
        // Xác minh và tìm đường dẫn cấu hình cho settings.json & keybindings.json
        for (const fileType of ["settings", "keybindings"] as const) {
            const cachedPath: string | undefined = context.globalState.get(`${fileType}Path`);

            // Xác minh đường dẫn đã cache: xóa nếu trỏ sai thư mục hoặc file không tồn tại
            if (cachedPath) {
                const isStale = await SyncController.isPathStale(cachedPath, logger);
                if (isStale) {
                    logger.info(`Cached path is stale, re-detecting: ${cachedPath}`);
                    await context.globalState.update(`${fileType}Path`, undefined);
                }
            }

            if (!context.globalState.get(`${fileType}Path`)) {
                const found = await SyncController.findConfigFile(fileType, logger);
                if (found) {
                    context.globalState.update(`${fileType}Path`, found);
                    logger.info(`Found ${fileType}.json: ${found}`);
                } else {
                    logger.error(
                        `Cannot find ${fileType}.json — opening file picker`,
                        "SyncController.initialize",
                        true
                    );
                    try {
                        const manualPath = await SyncController.setManualPath(fileType);
                        context.globalState.update(`${fileType}Path`, manualPath);
                    } catch {
                        logger.error(
                            `${fileType}.json is required. Please reactivate the extension.`,
                            "SyncController.initialize",
                            true
                        );
                        return undefined;
                    }
                }
            }
        }

        // Validate: settingsPath và keybindingsPath không được trỏ cùng 1 file
        const settingsPath = context.globalState.get<string>("settingsPath");
        const keybindingsPath = context.globalState.get<string>("keybindingsPath");
        if (settingsPath && keybindingsPath && settingsPath === keybindingsPath) {
            logger.warn(`Settings and keybindings paths are identical: ${settingsPath} — re-detecting keybindings`);
            await context.globalState.update("keybindingsPath", undefined);
            const found = await SyncController.findConfigFile("keybindings", logger);
            if (found) {
                await context.globalState.update("keybindingsPath", found);
                logger.info(`Re-detected keybindings.json: ${found}`);
            } else {
                logger.error(
                    "Cannot find keybindings.json — opening file picker",
                    "SyncController.initialize",
                    true
                );
                try {
                    const manualPath = await SyncController.setManualPath("keybindings");
                    await context.globalState.update("keybindingsPath", manualPath);
                } catch {
                    logger.error(
                        "keybindings.json is required. Please reactivate the extension.",
                        "SyncController.initialize",
                        true
                    );
                    return undefined;
                }
            }
        }

        return new SyncController(logger, context);
    }

    /** Kiểm tra đường dẫn cache có còn hợp lệ không (file tồn tại + đúng thư mục Antigravity IDE) */
    private static async isPathStale(cachedPath: string, logger: Logger): Promise<boolean> {
        // Phát hiện đường dẫn thuộc thư mục "Antigravity" cũ (không phải "Antigravity IDE")
        const normalizedPath = cachedPath.replace(/\\/g, "/");
        if (/\/Antigravity\/User\//i.test(normalizedPath) && !/\/Antigravity IDE\/User\//i.test(normalizedPath)) {
            logger.info(`Path belongs to legacy Antigravity (not Antigravity IDE): ${cachedPath}`);
            return true;
        }

        // Phát hiện đường dẫn cross-platform (VD: Windows path cache trên Linux)
        const currentPlatform = os.platform();
        if (currentPlatform !== "win32" && /^[A-Z]:\\/i.test(cachedPath)) {
            logger.info(`Windows path detected on ${currentPlatform}: ${cachedPath}`);
            return true;
        }
        if (currentPlatform === "win32" && cachedPath.startsWith("/")) {
            logger.info(`Unix path detected on Windows: ${cachedPath}`);
            return true;
        }

        // Kiểm tra file có tồn tại không
        try {
            await workspace.fs.stat(Uri.file(cachedPath));
            return false;
        } catch {
            logger.info(`Cached file no longer exists: ${cachedPath}`);
            return true;
        }
    }

    /** Try multiple possible paths to find config file — auto-creates at default path if missing */
    private static async findConfigFile(
        file: "settings" | "keybindings",
        logger: Logger
    ): Promise<string | null> {
        const candidates = SyncController.getConfigPaths(`${file}.json`);
        for (const candidatePath of candidates) {
            try {
                await workspace.fs.stat(Uri.file(candidatePath));
                return candidatePath;
            } catch {
                logger.info(`Not found: ${candidatePath}`);
            }
        }

        // Auto-create at first candidate path instead of requiring manual file picker
        if (candidates.length > 0) {
            const defaultPath = candidates[0];
            try {
                const defaultContent = file === "settings" ? "{}" : "[]";
                await mkdir(path.dirname(defaultPath), { recursive: true });
                await writeFile(defaultPath, defaultContent);
                logger.info(`Created default ${file}.json at: ${defaultPath}`);
                return defaultPath;
            } catch (err) {
                logger.error(`Failed to create default ${file}.json`, "findConfigFile", false, err);
            }
        }

        return null;
    }

    /** Trả về danh sách các đường dẫn cấu hình khả dĩ cho tệp hoặc thư mục tương đối */
    private static getConfigPaths(relativePath: string): string[] {
        const appName = "Antigravity IDE";
        switch (os.platform()) {
            case "win32":
                return [
                    `${process.env.APPDATA}\\${appName}\\User\\${relativePath}`,
                    `${process.env.USERPROFILE}\\AppData\\Roaming\\${appName}\\User\\${relativePath}`,
                ];
            case "darwin":
                return [
                    `${process.env.HOME}/Library/Application Support/${appName}/User/${relativePath}`,
                    `${os.homedir()}/Library/Application Support/${appName}/User/${relativePath}`,
                ];
            default:
                return [
                    `${process.env.HOME}/.config/${appName}/User/${relativePath}`,
                    `${process.env.XDG_CONFIG_HOME || `${os.homedir()}/.config`}/${appName}/User/${relativePath}`,
                    `${os.homedir()}/.config/${appName}/User/${relativePath}`,
                ];
        }
    }

    /** Open file dialog for manual config file selection */
    public static async setManualPath(
        t: "keybindings" | "settings",
        title?: string
    ): Promise<string> {
        const manualPath = (await window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters: { "JSON files": ["json"] },
            title: title || `Select ${t}.json file`,
        }))!;
        return manualPath[0].fsPath;
    }

    /** Read current config based on enabled sync items */
    public async getActiveProfile(syncItems: ISyncItem[]): Promise<IProfile> {
        const data: Record<string, any> = {};

        for (const item of syncItems.filter(i => i.enabled)) {
            switch (item.key) {
                case "settings":
                    data.settings = await this.readConfigRaw("settings");
                    break;
                case "keybindings":
                    data.keybindings = await this.readConfigRaw("keybindings");
                    break;
                case "extensions":
                    data.extensions = this.getExtensions();
                    break;
                case "snippets":
                    data.snippets = await this.readSnippets();
                    break;
                default:
                    break;
            }
        }

        return { profileName: "", data };
    }

    /** Write config based on enabled sync items (extensions handled by provider separately) */
    public async updateLocalProfile(profile: IProfile, syncItems: ISyncItem[]) {
        for (const item of syncItems.filter(i => i.enabled)) {
            switch (item.key) {
                case "settings": {
                    const settingsPath: string = this.context.globalState.get("settingsPath")!;
                    if (profile.data.settings) {
                        await this.writeConfigRaw(settingsPath, profile.data.settings);
                    }
                    break;
                }
                case "keybindings": {
                    const keybindingsPath: string = this.context.globalState.get("keybindingsPath")!;
                    if (profile.data.keybindings) {
                        await this.writeConfigRaw(keybindingsPath, profile.data.keybindings);
                    }
                    break;
                }
                case "snippets": {
                    if (profile.data.snippets) {
                        await this.writeSnippets(profile.data.snippets);
                    }
                    break;
                }
                // extensions handled by provider (via getExtensionDiff + applyExtensionSync)
                default:
                    break;
            }
        }
    }

    /** Read config file as base64 — preserves comments/whitespace */
    private async readConfigRaw(t: "keybindings" | "settings"): Promise<string | undefined> {
        let filePath: string;
        try {
            filePath = this.context.globalState.get(`${t}Path`)!;
        } catch {
            this.logger.error(`${t} path has not been set`, "SyncController.readConfigRaw", true);
            return undefined;
        }
        try {
            const buffer = await readFile(filePath);
            return buffer.toString("base64");
        } catch (error) {
            this.logger.error(`Failed to read ${t} file: ${filePath}`, "SyncController.readConfigRaw", true, error);
            return undefined;
        }
    }

    /** Write base64-encoded config file back to disk */
    private async writeConfigRaw(filePath: string, base64Content: string): Promise<void> {
        try {
            await workspace.fs.writeFile(
                Uri.file(filePath),
                Buffer.from(base64Content, "base64")
            );
            this.logger.info(`Configuration file updated: ${filePath}`);
        } catch (error) {
            this.logger.error(`Failed to write config file: ${filePath}`, "SyncController.writeConfigRaw", true, error);
            throw error;
        }
    }

    /** Get list of installed extensions (excluding built-in), normalized to lowercase for gallery compatibility */
    private getExtensions(): string[] {
        const excludeSet = new Set(
            (
                workspace
                    .getConfiguration("antigravitysync")
                    .get<string[]>("excludeExtensions") || []
            ).map((id) => id.toLowerCase())
        );
        return extensions.all
            .filter((ext: Extension<any>) => !ext.packageJSON.isBuiltin)
            .map((ext: Extension<any>) => ext.id.toLowerCase())
            .filter((id) => !excludeSet.has(id));
    }

    // ===== Snippets helpers =====

    /** Try multiple possible paths to find a config directory */
    private static async findConfigDir(dir: string, logger: Logger): Promise<string | null> {
        const candidates = SyncController.getConfigPaths(dir);
        for (const p of candidates) {
            try {
                await workspace.fs.stat(Uri.file(p));
                return p;
            } catch {
                logger.info(`Not found: ${p}`);
            }
        }
        return null;
    }

    /** Read all snippet files → bundled object { fileName: base64content } */
    private async readSnippets(): Promise<Record<string, string>> {
        const dir = await SyncController.findConfigDir("snippets", this.logger);
        const bundle: Record<string, string> = {};
        if (!dir) { return bundle; }
        try {
            const entries = await readdir(dir);
            for (const entry of entries) {
                if (entry.endsWith(".json") || entry.endsWith(".code-snippets")) {
                    const filePath = path.join(dir, entry);
                    const raw = await readFile(filePath);
                    bundle[entry] = raw.toString("base64");
                }
            }
        } catch {
            // Directory doesn't exist or is empty
        }
        return bundle;
    }

    /** Write bundled snippets back to individual files */
    private async writeSnippets(bundle: Record<string, string>): Promise<void> {
        let dir = await SyncController.findConfigDir("snippets", this.logger);
        if (!dir) {
            // Fallback: create at first candidate path
            dir = SyncController.getConfigPaths("snippets")[0];
        }
        await mkdir(dir, { recursive: true });
        for (const [fileName, base64Content] of Object.entries(bundle)) {
            const filePath = path.join(dir, fileName);
            await writeFile(filePath, Buffer.from(base64Content, "base64"));
        }
        this.logger.info(`Snippets synced: ${Object.keys(bundle).length} file(s)`);
    }

    /** Compare local vs remote extensions — returns diff for provider confirmation */
    public getExtensionDiff(remoteList: string[]): { toInstall: string[]; toDelete: string[] } {
        const localList = this.getExtensions();
        const localSet = new Set(localList.map((id) => id.toLowerCase()));
        const normalizedRemote = remoteList.map((id) => id.toLowerCase());
        const remoteSet = new Set(normalizedRemote);

        return {
            toInstall: normalizedRemote.filter((id) => !localSet.has(id)),
            toDelete: localList.filter((id) => !remoteSet.has(id.toLowerCase())),
        };
    }

    /** Apply extension sync — install/uninstall without confirm (provider already confirmed) */
    public async applyExtensionSync(
        toInstall: string[],
        toDelete: string[]
    ): Promise<{ needsReload: boolean; failedInstall: string[]; failedUninstall: string[] }> {
        let needsReload = false;
        const failedInstall: string[] = [];
        const failedUninstall: string[] = [];

        for (const rawId of toDelete) {
            const id = rawId.toLowerCase();
            try {
                await commands.executeCommand("workbench.extensions.uninstallExtension", id);
                needsReload = true;
            } catch (error) {
                failedUninstall.push(id);
                this.logger.error(`Failed to uninstall ${id}`, "applyExtensionSync", false, error);
            }
        }

        for (const rawId of toInstall) {
            const id = rawId.toLowerCase();
            try {
                await commands.executeCommand("workbench.extensions.installExtension", id);
                needsReload = true;
            } catch {
                this.logger.info(`Primary install failed for ${id}, trying VSIX fallback...`);
                try {
                    await this.installExtensionViaVsixFallback(id);
                    needsReload = true;
                } catch (fallbackError) {
                    failedInstall.push(id);
                    this.logger.error(`Failed to install ${id}`, "applyExtensionSync", false, fallbackError);
                }
            }
        }

        return { needsReload, failedInstall, failedUninstall };
    }

    /** Fallback: download .vsix from VS Code Marketplace or Open VSX and install via Uri */
    private async installExtensionViaVsixFallback(id: string): Promise<void> {
        if (!/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i.test(id)) {
            throw new Error(`Invalid extension ID format: ${id}`);
        }

        const vsixUrl = await this.resolveVsixDownloadUrl(id);
        if (!vsixUrl) {
            throw new Error(`Could not find VSIX download URL for ${id}`);
        }

        const tempPath = path.join(os.tmpdir(), `${id}-${Date.now()}.vsix`);
        try {
            await this.httpsDownloadToFile(vsixUrl, tempPath, 200 * 1024 * 1024);
            await this.verifyZipMagicBytes(tempPath);
            await commands.executeCommand("workbench.extensions.installExtension", Uri.file(tempPath));
            this.logger.info(`Installed ${id} via VSIX fallback`);
        } finally {
            await unlink(tempPath).catch(() => {});
        }
    }

    /** Map current OS/arch to VS Code gallery targetPlatform */
    private getTargetPlatform(): string | undefined {
        const key = `${process.platform}-${process.arch}`;
        const supported = new Set([
            "win32-x64",
            "win32-arm64",
            "linux-x64",
            "linux-arm64",
            "linux-arm",
            "darwin-x64",
            "darwin-arm64",
        ]);
        if (!supported.has(key)) {
            return undefined;
        }
        return key === "linux-arm" ? "linux-armhf" : key;
    }

    /** Query configured marketplace first, then fallback to the other gallery for .vsix URL */
    private async resolveVsixDownloadUrl(id: string): Promise<string | null> {
        const galleryUrl =
            workspace
                .getConfiguration("antigravity")
                .get<string>("marketplaceExtensionGalleryServiceURL") || "";
        const preferVsCodeMarketplace = galleryUrl.includes("marketplace.visualstudio.com");
        const targetPlatform = this.getTargetPlatform();

        const resolvers = preferVsCodeMarketplace
            ? [
                  () => this.lookupVsCodeMarketplace(id, targetPlatform),
                  () => this.lookupOpenVsx(id, targetPlatform),
              ]
            : [
                  () => this.lookupOpenVsx(id, targetPlatform),
                  () => this.lookupVsCodeMarketplace(id, targetPlatform),
              ];

        for (const resolve of resolvers) {
            const url = await resolve();
            if (url) {
                return url;
            }
        }
        return null;
    }

    /** Look up .vsix download URL from VS Code Marketplace API */
    private async lookupVsCodeMarketplace(
        id: string,
        targetPlatform?: string
    ): Promise<string | null> {
        try {
            const queryBody = JSON.stringify({
                filters: [
                    {
                        criteria: [
                            { filterType: 8, value: "Microsoft.VisualStudio.Code" },
                            { filterType: 7, value: id },
                        ],
                    },
                ],
                flags: 914,
            });
            const raw = await this.httpsRequestBuffer(
                "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery",
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Accept: "application/json;api-version=3.0-preview.1",
                        "Content-Length": String(Buffer.byteLength(queryBody)),
                    },
                    body: queryBody,
                    maxBytes: 5 * 1024 * 1024,
                }
            );
            const data = JSON.parse(raw.toString("utf8"));
            const versions: any[] = data?.results?.[0]?.extensions?.[0]?.versions || [];
            if (!Array.isArray(versions) || versions.length === 0) {
                return null;
            }

            const isPreRelease = (v: any) =>
                Array.isArray(v?.properties) &&
                v.properties.some(
                    (p: any) =>
                        p.key === "Microsoft.VisualStudio.Code.PreRelease" && p.value === "true"
                );
            const stableVersions = versions.filter((v) => !isPreRelease(v));
            const pool = stableVersions.length > 0 ? stableVersions : versions;

            const chosen =
                (targetPlatform && pool.find((v) => v.targetPlatform === targetPlatform)) ||
                pool.find((v) => !v.targetPlatform || v.targetPlatform === "universal") ||
                pool[0];

            const files = chosen?.files;
            if (Array.isArray(files)) {
                const vsixFile = files.find(
                    (f: any) => f.assetType === "Microsoft.VisualStudio.Services.VSIXPackage" && f.source
                );
                if (vsixFile?.source) {
                    return vsixFile.source;
                }
            }
        } catch (err) {
            this.logger.info(`VS Code Marketplace lookup failed for ${id}: ${err}`);
        }
        return null;
    }

    /** Look up .vsix download URL from Open VSX API */
    private async lookupOpenVsx(id: string, targetPlatform?: string): Promise<string | null> {
        const dotIdx = id.indexOf(".");
        if (dotIdx <= 0) {
            return null;
        }
        const publisher = encodeURIComponent(id.slice(0, dotIdx));
        const name = encodeURIComponent(id.slice(dotIdx + 1));
        const endpoints = targetPlatform
            ? [
                  `https://open-vsx.org/api/${publisher}/${name}/${encodeURIComponent(targetPlatform)}/latest`,
                  `https://open-vsx.org/api/${publisher}/${name}`,
              ]
            : [`https://open-vsx.org/api/${publisher}/${name}`];

        for (const endpoint of endpoints) {
            try {
                const raw = await this.httpsRequestBuffer(endpoint, { maxBytes: 5 * 1024 * 1024 });
                const data = JSON.parse(raw.toString("utf8"));
                if (data?.files?.download) {
                    return data.files.download;
                }
            } catch (err) {
                this.logger.info(`Open VSX lookup failed for ${endpoint}: ${err}`);
            }
        }
        return null;
    }

    /** Verify downloaded file begins with ZIP magic bytes (PK\x03\x04) */
    private async verifyZipMagicBytes(filePath: string): Promise<void> {
        const fh = await open(filePath, "r");
        try {
            const header = Buffer.alloc(4);
            const { bytesRead } = await fh.read(header, 0, 4, 0);
            if (bytesRead < 4 || header[0] !== 0x50 || header[1] !== 0x4b || header[2] !== 0x03 || header[3] !== 0x04) {
                throw new Error("Downloaded file is not a valid VSIX/ZIP archive");
            }
        } finally {
            await fh.close();
        }
    }

    /** Perform HTTPS-only request returning Buffer with size limit and redirect handling */
    private httpsRequestBuffer(
        url: string,
        opts: {
            method?: string;
            headers?: Record<string, string>;
            body?: string;
            maxRedirects?: number;
            maxBytes?: number;
        } = {}
    ): Promise<Buffer> {
        const maxRedirects = opts.maxRedirects ?? 5;
        const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
        return new Promise((resolve, reject) => {
            const parsed = new URL(url);
            if (parsed.protocol !== "https:") {
                reject(new Error(`Refusing non-HTTPS URL: ${parsed.protocol}`));
                return;
            }
            const req = https.request(
                {
                    hostname: parsed.hostname,
                    port: parsed.port || undefined,
                    path: parsed.pathname + parsed.search,
                    method: opts.method || "GET",
                    timeout: 15_000,
                    headers: {
                        "User-Agent": "Antigravity-Sync",
                        ...(opts.headers || {}),
                    },
                },
                (res) => {
                    const status = res.statusCode || 0;
                    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && maxRedirects > 0) {
                        res.resume();
                        const nextUrl = new URL(res.headers.location, url).toString();
                        this.httpsRequestBuffer(nextUrl, { maxRedirects: maxRedirects - 1, maxBytes })
                            .then(resolve)
                            .catch(reject);
                        return;
                    }
                    if (status < 200 || status >= 300) {
                        res.resume();
                        reject(new Error(`HTTP ${status} for ${url}`));
                        return;
                    }
                    const chunks: Buffer[] = [];
                    let totalBytes = 0;
                    res.on("data", (chunk: Buffer) => {
                        totalBytes += chunk.length;
                        if (totalBytes > maxBytes) {
                            req.destroy(new Error(`Response exceeded max size (${maxBytes} bytes)`));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    res.on("end", () => resolve(Buffer.concat(chunks)));
                }
            );
            req.on("timeout", () => {
                req.destroy(new Error(`Request timed out for ${url}`));
            });
            req.on("error", reject);
            if (opts.body) {
                req.write(opts.body);
            }
            req.end();
        });
    }

    /** Stream HTTPS-only download directly to disk with size limit and redirect handling */
    private httpsDownloadToFile(
        url: string,
        destPath: string,
        maxBytes: number,
        maxRedirects = 5
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            const parsed = new URL(url);
            if (parsed.protocol !== "https:") {
                reject(new Error(`Refusing non-HTTPS download URL: ${parsed.protocol}`));
                return;
            }
            const req = https.request(
                {
                    hostname: parsed.hostname,
                    port: parsed.port || undefined,
                    path: parsed.pathname + parsed.search,
                    method: "GET",
                    timeout: 30_000,
                    headers: { "User-Agent": "Antigravity-Sync" },
                },
                (res) => {
                    const status = res.statusCode || 0;
                    if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && maxRedirects > 0) {
                        res.resume();
                        const nextUrl = new URL(res.headers.location, url).toString();
                        this.httpsDownloadToFile(nextUrl, destPath, maxBytes, maxRedirects - 1)
                            .then(resolve)
                            .catch(reject);
                        return;
                    }
                    if (status < 200 || status >= 300) {
                        res.resume();
                        reject(new Error(`HTTP ${status} downloading VSIX`));
                        return;
                    }

                    const fileStream = createWriteStream(destPath);
                    let totalBytes = 0;
                    let settled = false;
                    const fail = (err: Error) => {
                        if (settled) { return; }
                        settled = true;
                        fileStream.destroy();
                        req.destroy();
                        reject(err);
                    };

                    res.on("data", (chunk: Buffer) => {
                        totalBytes += chunk.length;
                        if (totalBytes > maxBytes) {
                            fail(new Error(`VSIX exceeded max size (${maxBytes} bytes)`));
                        }
                    });
                    res.on("error", fail);
                    fileStream.on("error", fail);
                    fileStream.on("finish", () => {
                        if (!settled) {
                            settled = true;
                            resolve();
                        }
                    });
                    res.pipe(fileStream);
                }
            );
            req.on("timeout", () => {
                req.destroy(new Error(`Download timed out for ${url}`));
            });
            req.on("error", reject);
            req.end();
        });
    }
}
