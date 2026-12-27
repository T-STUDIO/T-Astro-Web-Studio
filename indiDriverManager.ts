import { Request, Response, Application } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { spawn, exec, execSync, execFileSync, ChildProcess } from 'child_process';
import net from 'net';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Memory fallback of typical INDI Drivers for robustness in environments with no /usr/share/indi
const FALLBACK_DRIVERS = [
    { name: 'CCD Simulator', bin: 'indi_simulator_ccd', group: 'CCDs' },
    { name: 'Telescope Simulator', bin: 'indi_simulator_telescope', group: 'Telescopes' },
    { name: 'ZWO CCD', bin: 'indi_zwo_ccd', group: 'CCDs' },
    { name: 'QHY CCD', bin: 'indi_qhy_ccd', group: 'CCDs' },
    { name: 'GPhoto CCD', bin: 'indi_gphoto_ccd', group: 'CCDs' },
    { name: 'Atik CCD', bin: 'indi_atik_ccd', group: 'CCDs' },
    { name: 'SVBony CCD', bin: 'indi_svbony_ccd', group: 'CCDs' },
    { name: 'EQMod Mount', bin: 'indi_eqmod_telescope', group: 'Telescopes' },
    { name: 'LX200 Basic GP', bin: 'indi_lx200basic', group: 'Telescopes' },
    { name: 'Celestron GPS', bin: 'indi_celestron_gps', group: 'Telescopes' },
    { name: 'SynScan Mount', bin: 'indi_synscan', group: 'Telescopes' },
    { name: 'ZWO EAF Focuser', bin: 'indi_zwo_eaf', group: 'Focusers' },
    { name: 'MyFocuserPro2', bin: 'indi_myfocuserpro2', group: 'Focusers' },
    { name: 'MoonLite Focuser', bin: 'indi_moonlite', group: 'Focusers' },
    { name: 'INDI Rolldome', bin: 'indi_roll_dome', group: 'Domes' },
    { name: 'Filter Wheel (ASI)', bin: 'indi_asi_wheel', group: 'Filter Wheels' },
    { name: 'Arduino Switcher', bin: 'indi_arduino_switcher', group: 'Auxiliary' },
    { name: 'GPS Simulator', bin: 'indi_simulator_gps', group: 'Auxiliary' },
    { name: 'SQM Weather', bin: 'indi_sqm_weather', group: 'Auxiliary' },
    { name: 'GPIO Switch', bin: 'indi_rpi_gpio', group: 'Auxiliary' }
];

interface DriverInfo {
    name: string;
    bin: string;
    group: string;
}

type DriverSource =
    | { kind: 'host' }
    | { kind: 'flatpak'; appId: string; branch: string; installation: 'user' | 'system' }
    | { kind: 'macos'; appName: string; indiserverPath: string; driverBinDirs: string[] };

export class IndiDriverManager {
    private static instance: IndiDriverManager | null = null;
    private activeIndiProcess: ChildProcess | null = null;
    private activeFlatpakInstanceId: string | null = null;
    private driverSources: Map<string, DriverSource> = new Map();
    private bridgeWsServer: WebSocketServer | null = null;
    private currentBridgePort: number = 8625; // デフォルト 8625
    private currentTargetHost: string = '127.0.0.1'; // デフォルト 127.0.0.1

    private constructor() {}

    public static getInstance(): IndiDriverManager {
        if (!IndiDriverManager.instance) {
            IndiDriverManager.instance = new IndiDriverManager();
        }
        return IndiDriverManager.instance;
    }

    /**
     * 保存されている分類やドライバ名一覧を available_drivers_cache.json から読み込む
     */
    public getAvailableDrivers(): DriverInfo[] {
        const cachePath = path.join(process.cwd(), 'available_drivers_cache.json');
        try {
            if (fs.existsSync(cachePath)) {
                const content = fs.readFileSync(cachePath, 'utf-8');
                return JSON.parse(content);
            }
        } catch (e) {
            console.error('[IndiDriverManager] Failed to read available_drivers_cache.json:', e);
        }
        return [];
    }

    /**
     * XMLを読み込み、分類に分けてドライバ名を抽出してファイル (available_drivers_cache.json) に保存する
     */
    public scanAndSaveDrivers(): void {
        const driversList: DriverInfo[] = [];
        const seenBins = new Set<string>();
        this.driverSources.clear();
        const indiXmlDir = '/usr/share/indi';

        // 1. 既存のホスト (/usr/share/indi: apt 等) を最優先で走査
        try {
            if (fs.existsSync(indiXmlDir)) {
                this.scanXmlDirectory(indiXmlDir, { kind: 'host' }, driversList, seenBins);
            }
        } catch (e) {
            console.error('[IndiDriverManager] Error scanning /usr/share/indi:', e);
        }

        // 2. Linux の場合のみ Flatpak アプリ内 INDI を追加走査
        if (process.platform === 'linux') {
            this.scanFlatpakDrivers(driversList, seenBins);
        }

        // 3. macOS の場合のみ KStars.app / INDIStarter.app 内 INDI を追加走査
        if (process.platform === 'darwin') {
            this.scanMacosBundledDrivers(driversList, seenBins);
        }

        if (driversList.length === 0) {
            console.log('[IndiDriverManager] No XML drivers found in /usr/share/indi, using FALLBACK_DRIVERS');
            driversList.push(...FALLBACK_DRIVERS);
            for (const d of FALLBACK_DRIVERS) {
                if (!this.driverSources.has(d.bin)) {
                    this.driverSources.set(d.bin, { kind: 'host' });
                }
            }
        }

        const cachePath = path.join(process.cwd(), 'available_drivers_cache.json');
        try {
            fs.writeFileSync(cachePath, JSON.stringify(driversList, null, 2), 'utf-8');
            console.log(`[IndiDriverManager] Scanned and saved ${driversList.length} drivers to ${cachePath}`);
        } catch (e) {
            console.error('[IndiDriverManager] Failed to write available_drivers_cache.json:', e);
        }
    }

    private scanXmlDirectory(
        indiXmlDir: string,
        source: DriverSource,
        driversList: DriverInfo[],
        seenBins: Set<string>
    ): void {
        const files = fs.readdirSync(indiXmlDir);
        for (const file of files) {
            if (file.endsWith('.xml')) {
                const filePath = path.join(indiXmlDir, file);
                const content = fs.readFileSync(filePath, 'utf-8');

                // 1. devGroup ごとにブロック分割を試みる
                const devGroupRegex = /<devGroup\s+group=["']([^"']+)["'][^>]*?>([\s\S]*?)<\/devGroup>/gi;
                let groupMatch;
                let hasGroups = false;

                while ((groupMatch = devGroupRegex.exec(content)) !== null) {
                    hasGroups = true;
                    const rawGroup = groupMatch[1];
                    const groupInner = groupMatch[2];

                    // devGroup内の device を抽出
                    const deviceRegex = /<device\b([^>]*?)>([\s\S]*?)<\/device>/gi;
                    let deviceMatch;
                    while ((deviceMatch = deviceRegex.exec(groupInner)) !== null) {
                        const deviceAttrs = deviceMatch[1];
                        const deviceInner = deviceMatch[2];

                        const deviceLabelMatch = /label=["']([^"']+)["']/i.exec(deviceAttrs);
                        const deviceLabel = deviceLabelMatch ? deviceLabelMatch[1] : '';

                        // device内の driver を抽出
                        const driverRegex = /<driver\b([^>]*?)>([\s\S]*?)<\/driver>/gi;
                        let driverMatch;
                        while ((driverMatch = driverRegex.exec(deviceInner)) !== null) {
                            const driverAttrs = driverMatch[1];
                            const binVal = driverMatch[2].trim();

                            const driverNameMatch = /name=["']([^"']+)["']/i.exec(driverAttrs);
                            const driverName = driverNameMatch ? driverNameMatch[1].trim() : (deviceLabel || binVal);

                            if (binVal) {
                                const group = this.mapGroup(rawGroup, deviceAttrs + " " + deviceInner);
                                if (!seenBins.has(binVal)) {
                                    seenBins.add(binVal);
                                    driversList.push({ name: driverName, bin: binVal, group });
                                    this.driverSources.set(binVal, source);
                                }
                            }
                        }
                    }
                }

                // 2. devGroup がない、あるいはうまくパースできなかった場合のフラットな走査
                if (!hasGroups) {
                    // device単体の走査
                    const deviceRegex = /<device\b([^>]*?)>([\s\S]*?)<\/device>/gi;
                    let deviceMatch;
                    let hasDevices = false;

                    while ((deviceMatch = deviceRegex.exec(content)) !== null) {
                        hasDevices = true;
                        const deviceAttrs = deviceMatch[1];
                        const deviceInner = deviceMatch[2];

                        const deviceLabelMatch = /label=["']([^"']+)["']/i.exec(deviceAttrs);
                        const deviceLabel = deviceLabelMatch ? deviceLabelMatch[1] : '';

                        const driverRegex = /<driver\b([^>]*?)>([\s\S]*?)<\/driver>/gi;
                        let driverMatch;
                        while ((driverMatch = driverRegex.exec(deviceInner)) !== null) {
                            const driverAttrs = driverMatch[1];
                            const binVal = driverMatch[2].trim();

                            const driverNameMatch = /name=["']([^"']+)["']/i.exec(driverAttrs);
                            const driverName = driverNameMatch ? driverNameMatch[1].trim() : (deviceLabel || binVal);

                            if (binVal) {
                                const group = this.mapGroup('', deviceAttrs + " " + deviceInner + " " + driverAttrs);
                                if (!seenBins.has(binVal)) {
                                    seenBins.add(binVal);
                                    driversList.push({ name: driverName, bin: binVal, group });
                                    this.driverSources.set(binVal, source);
                                }
                            }
                        }
                    }

                    // さらに、deviceタグすらなく、driverタグだけの超フラットな個別ファイルである場合
                    if (!hasDevices) {
                        const driverRegex = /<driver\b([^>]*?)>([\s\S]*?)<\/driver>/gi;
                        let driverMatch;
                        while ((driverMatch = driverRegex.exec(content)) !== null) {
                            const driverAttrs = driverMatch[1];
                            const innerText = driverMatch[2].trim();

                            let binVal = '';
                            let driverName = '';

                            const nameMatch = /name=["']([^"']+)["']/i.exec(driverAttrs);
                            if (nameMatch) {
                                driverName = nameMatch[1].trim();
                            }

                            // タグの中身がバイナリ名か（改行や <bin> タグがないかチェック）
                            if (innerText.includes('<bin>')) {
                                const binTagMatch = /<bin>([\s\S]*?)<\/bin>/i.exec(innerText);
                                if (binTagMatch) binVal = binTagMatch[1].trim();
                            } else if (!innerText.includes('<')) {
                                binVal = innerText;
                            }

                            if (binVal) {
                                if (!driverName) {
                                    driverName = binVal;
                                }
                                const group = this.mapGroup('', driverAttrs + " " + innerText);
                                if (!seenBins.has(binVal)) {
                                    seenBins.add(binVal);
                                    driversList.push({ name: driverName, bin: binVal, group });
                                    this.driverSources.set(binVal, source);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private scanFlatpakDrivers(driversList: DriverInfo[], seenBins: Set<string>): void {
        let listOutput = '';
        try {
            listOutput = execFileSync(
                'flatpak',
                ['list', '--app', '--columns=application,branch,installation'],
                { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
            );
        } catch {
            // flatpak 未導入または実行不可の環境では既存挙動に影響させずスキップ
            return;
        }

        const seenApps = new Set<string>();
        const lines = listOutput.split(/\r?\n/);

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;

            const parts = line.split(/\t+|\s+/);
            if (parts.length < 3) continue;

            const appId = parts[0];
            const branch = parts[1];
            const installationRaw = parts[2];
            if (installationRaw !== 'user' && installationRaw !== 'system') continue;

            const appKey = `${installationRaw}:${appId}:${branch}`;
            if (seenApps.has(appKey)) continue;
            seenApps.add(appKey);

            const scopeFlag = installationRaw === 'user' ? '--user' : '--system';
            let location = '';
            try {
                location = execFileSync(
                    'flatpak',
                    ['info', scopeFlag, '--show-location', `${appId}//${branch}`],
                    { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
                ).trim();
            } catch {
                continue;
            }

            if (!location) continue;
            const indiXmlDir = path.join(location, 'files', 'share', 'indi');
            const indiserverPath = path.join(location, 'files', 'bin', 'indiserver');

            try {
                if (!fs.existsSync(indiXmlDir) || !fs.statSync(indiXmlDir).isDirectory()) continue;
                if (!fs.existsSync(indiserverPath) || !fs.statSync(indiserverPath).isFile()) continue;

                const beforeCount = driversList.length;
                const source: DriverSource = {
                    kind: 'flatpak',
                    appId,
                    branch,
                    installation: installationRaw
                };
                this.scanXmlDirectory(indiXmlDir, source, driversList, seenBins);
                const addedCount = driversList.length - beforeCount;
                if (addedCount > 0) {
                    console.log(`[IndiDriverManager] Added ${addedCount} drivers from Flatpak ${appId}//${branch} (${installationRaw})`);
                }
            } catch (e) {
                console.error(`[IndiDriverManager] Error scanning Flatpak ${appId}//${branch} (${installationRaw}):`, e);
            }
        }
    }

    private scanMacosBundledDrivers(driversList: DriverInfo[], seenBins: Set<string>): void {
        const appRoots = ['/Applications', path.join(os.homedir(), 'Applications')];
        const targetNamesLower = new Set(['kstars.app', 'indistarter.app']);

        const indiserverRelCandidates = [
            path.join('Contents', 'MacOS', 'indi', 'indiserver'),
            path.join('Contents', 'MacOS', 'indiserver'),
            path.join('Contents', 'Resources', 'indi', 'indiserver'),
            path.join('Contents', 'Resources', 'bin', 'indiserver'),
            path.join('Contents', 'MacOS', 'bin', 'indiserver')
        ];

        const xmlRelCandidates = [
            path.join('Contents', 'Resources', 'DriverSupport'),
            path.join('Contents', 'Resources', 'indi'),
            path.join('Contents', 'Resources', 'share', 'indi'),
            path.join('Contents', 'MacOS', 'indi', 'share', 'indi'),
            path.join('Contents', 'MacOS', 'share', 'indi'),
            path.join('Contents', 'MacOS', 'indi'),
            path.join('Contents', 'Resources')
        ];

        const binDirRelCandidates = [
            path.join('Contents', 'MacOS', 'indi'),
            path.join('Contents', 'MacOS'),
            path.join('Contents', 'Resources', 'indi'),
            path.join('Contents', 'Resources', 'bin'),
            path.join('Contents', 'MacOS', 'bin')
        ];

        for (const rootDir of appRoots) {
            let entries: string[] = [];
            try {
                if (!fs.existsSync(rootDir) || !fs.statSync(rootDir).isDirectory()) continue;
                entries = fs.readdirSync(rootDir);
            } catch {
                continue;
            }

            for (const entry of entries) {
                if (!targetNamesLower.has(entry.toLowerCase())) continue;
                const appPath = path.join(rootDir, entry);

                try {
                    if (!fs.statSync(appPath).isDirectory()) continue;

                    let indiserverPath = '';
                    for (const rel of indiserverRelCandidates) {
                        const candidate = path.join(appPath, rel);
                        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                            indiserverPath = candidate;
                            break;
                        }
                    }
                    if (!indiserverPath) continue;

                    const driverBinDirs: string[] = [];
                    const seenDirs = new Set<string>();
                    const addBinDir = (dirPath: string) => {
                        if (!seenDirs.has(dirPath) && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
                            seenDirs.add(dirPath);
                            driverBinDirs.push(dirPath);
                        }
                    };
                    addBinDir(path.dirname(indiserverPath));
                    for (const rel of binDirRelCandidates) {
                        addBinDir(path.join(appPath, rel));
                    }

                    const source: DriverSource = {
                        kind: 'macos',
                        appName: entry,
                        indiserverPath,
                        driverBinDirs
                    };

                    const beforeCount = driversList.length;
                    for (const rel of xmlRelCandidates) {
                        const xmlDir = path.join(appPath, rel);
                        if (fs.existsSync(xmlDir) && fs.statSync(xmlDir).isDirectory()) {
                            this.scanXmlDirectory(xmlDir, source, driversList, seenBins);
                        }
                    }
                    const addedCount = driversList.length - beforeCount;
                    if (addedCount > 0) {
                        console.log(`[IndiDriverManager] Added ${addedCount} drivers from macOS app bundle ${entry}`);
                    }
                } catch (e) {
                    console.error(`[IndiDriverManager] Error scanning macOS app bundle ${appPath}:`, e);
                }
            }
        }
    }

    private getDriverSourceKey(source: DriverSource): string {
        if (source.kind === 'host') {
            return 'host';
        }
        if (source.kind === 'flatpak') {
            return `flatpak:${source.installation}:${source.appId}:${source.branch}`;
        }
        return `macos:${source.indiserverPath}`;
    }

    private describeDriverSource(source: DriverSource): string {
        if (source.kind === 'host') {
            return 'host (apt/PATH)';
        }
        if (source.kind === 'flatpak') {
            return `Flatpak ${source.appId}//${source.branch} (${source.installation})`;
        }
        return `macOS ${source.appName}`;
    }

    private mapGroup(rawGroup: string, searchContext: string): string {
        const targetGroup = rawGroup || '';
        if (targetGroup) {
            const tgLower = targetGroup.toLowerCase();
            if (tgLower.includes('telescope') || tgLower.includes('mount') || tgLower.includes('lx200') || tgLower.includes('eqmod') || tgLower.includes('gps')) {
                return 'Telescopes';
            } else if (tgLower.includes('focuser') || tgLower.includes('focus')) {
                return 'Focusers';
            } else if (tgLower.includes('dome') || tgLower.includes('roll_dome')) {
                return 'Domes';
            } else if (tgLower.includes('wheel') || tgLower.includes('filter')) {
                return 'Filter Wheels';
            } else if (tgLower.includes('ccd') || tgLower.includes('camera') || tgLower.includes('video') || tgLower.includes('gphoto') || tgLower.includes('guide')) {
                return 'CCDs';
            } else if (tgLower.includes('spectrograph')) {
                return 'Spectrographs';
            } else if (tgLower.includes('rotator')) {
                return 'Rotators';
            } else if (tgLower.includes('weather')) {
                return 'Weather';
            } else if (tgLower.includes('power')) {
                return 'Power';
            } else if (tgLower.includes('auxiliary') || tgLower.includes('aux')) {
                return 'Auxiliary';
            }
        }

        const mergedLower = searchContext.toLowerCase();
        if (mergedLower.includes('telescope') || mergedLower.includes('mount') || mergedLower.includes('lx200') || mergedLower.includes('eqmod') || mergedLower.includes('gps')) {
            return 'Telescopes';
        } else if (mergedLower.includes('focuser') || mergedLower.includes('focus')) {
            return 'Focusers';
        } else if (mergedLower.includes('dome') || mergedLower.includes('roll_dome')) {
            return 'Domes';
        } else if (mergedLower.includes('wheel') || mergedLower.includes('filter')) {
            return 'Filter Wheels';
        } else if (mergedLower.includes('ccd') || mergedLower.includes('camera') || mergedLower.includes('video') || mergedLower.includes('gphoto') || mergedLower.includes('guide')) {
            return 'CCDs';
        } else if (mergedLower.includes('spectrograph')) {
            return 'Spectrographs';
        } else if (mergedLower.includes('rotator')) {
            return 'Rotators';
        } else if (mergedLower.includes('weather')) {
            return 'Weather';
        } else if (mergedLower.includes('power')) {
            return 'Power';
        } else if (mergedLower.includes('auxiliary') || mergedLower.includes('aux')) {
            return 'Auxiliary';
        }
        return 'Others';
    }

    /**
     * 指定されたドライバを indiserver コマンドで一括起動する（安全な終了・起動）
     */
    public startIndiServer(selectedDrivers: string[]): Promise<{ status: string; message: string }> {
        return new Promise((resolve) => {
            console.log(`[IndiDriverManager] Starting indiserver with drivers:`, selectedDrivers);

            // 選択ドライバの起動元ソースを判定し、異なるソースの混在を拒否する（既存プロセス停止前にチェック）
            let targetSource: DriverSource = { kind: 'host' };
            if (selectedDrivers.length > 0) {
                const sourceMap = new Map<string, DriverSource>();
                for (const drv of selectedDrivers) {
                    const src = this.driverSources.get(drv) || { kind: 'host' };
                    sourceMap.set(this.getDriverSourceKey(src), src);
                }
                if (sourceMap.size > 1) {
                    const labels = Array.from(sourceMap.values()).map((s) => this.describeDriverSource(s));
                    return resolve({
                        status: 'error',
                        message: `異なる環境のドライバは同時に起動できません: ${labels.join(' / ')}`
                    });
                }
                targetSource = Array.from(sourceMap.values())[0];
            }

            // 1. 既存の indiserver プロセス、および今回のドライバ関連の古いプロセスを安全クリーンアップ
            this.stopIndiServer();

            // 外部コマンドで強制的なキルも叩いておく
            exec('pkill -9 indiserver || true', () => {
                // pkill が終わったら起動
                setTimeout(() => {
                    if (selectedDrivers.length === 0) {
                        return resolve({ status: 'ok', message: 'All driver processes cleared.' });
                    }

                    // 2. indiserver をバックグラウンドで起動
                    // indiserver -p 7624 がデフォルト
                    const args = ['-p', '7624', '-v', ...selectedDrivers];

                    try {
                        const childEnv = { ...process.env };
                        if (!childEnv.HOME) {
                            childEnv.HOME = process.env.HOME || '/home/pi' || '/root';
                        }

                        let spawnCmd = 'indiserver';
                        let spawnArgs = args;
                        let isFlatpak = false;

                        if (targetSource.kind === 'flatpak') {
                            const scopeFlag = targetSource.installation === 'user' ? '--user' : '--system';
                            spawnCmd = 'flatpak';
                            spawnArgs = [
                                'run',
                                scopeFlag,
                                `--branch=${targetSource.branch}`,
                                '--command=indiserver',
                                '--instance-id-fd=3',
                                targetSource.appId,
                                ...args
                            ];
                            isFlatpak = true;
                            console.log(`[IndiDriverManager] Spawning Flatpak indiserver: ${spawnCmd} ${spawnArgs.join(' ')}`);
                        } else if (targetSource.kind === 'macos') {
                            spawnCmd = targetSource.indiserverPath;
                            if (targetSource.driverBinDirs.length > 0) {
                                const currentPath = childEnv.PATH || '';
                                childEnv.PATH = currentPath
                                    ? `${targetSource.driverBinDirs.join(path.delimiter)}${path.delimiter}${currentPath}`
                                    : targetSource.driverBinDirs.join(path.delimiter);
                            }
                            console.log(`[IndiDriverManager] Spawning macOS bundled indiserver: ${spawnCmd} ${spawnArgs.join(' ')}`);
                        } else {
                            console.log(`[IndiDriverManager] Spawning indiserver directly: indiserver ${args.join(' ')}`);
                        }

                        const proc = spawn(spawnCmd, spawnArgs, {
                            detached: true,
                            stdio: isFlatpak ? ['ignore', 'ignore', 'ignore', 'pipe'] : 'ignore',
                            env: childEnv
                        });

                        this.activeIndiProcess = proc;

                        if (isFlatpak && proc.stdio[3]) {
                            const idStream = proc.stdio[3] as NodeJS.ReadableStream;
                            let idBuffer = '';
                            idStream.on('data', (chunk: Buffer | string) => {
                                idBuffer += chunk.toString();
                            });
                            idStream.on('end', () => {
                                const trimmed = idBuffer.trim();
                                if (trimmed && this.activeIndiProcess === proc) {
                                    this.activeFlatpakInstanceId = trimmed;
                                    console.log(`[IndiDriverManager] Captured Flatpak instance ID: ${trimmed}`);
                                }
                            });
                            idStream.on('error', () => {
                                // ignore pipe read errors on exit
                            });
                        }

                        proc.unref(); // 親プロセスから独立させて非同期に稼働し続ける

                        let hasErrored = false;
                        const errorHandler = (err: any) => {
                            console.error('[IndiDriverManager] Failed to spawn indiserver:', err);
                            hasErrored = true;
                            if (this.activeIndiProcess === proc) {
                                this.activeIndiProcess = null;
                                this.activeFlatpakInstanceId = null;
                            }
                            resolve({ status: 'error', message: `Failed to spawn indiserver (${spawnCmd}): ${err.message}` });
                        };

                        proc.on('error', errorHandler);

                        proc.on('exit', (code, signal) => {
                            console.log(`[IndiDriverManager] indiserver exited with code ${code}, signal ${signal}`);
                            if (this.activeIndiProcess === proc) {
                                this.activeIndiProcess = null;
                                this.activeFlatpakInstanceId = null;
                            }
                        });

                        // 300ms 待ってエラーが起きなければ、無事 spawn 成功したと見なして resolve する
                        setTimeout(() => {
                            if (proc && proc.off) {
                                proc.off('error', errorHandler); // 初期起動監視終了のためリスナー解除
                            }
                            if (!hasErrored) {
                                resolve({ status: 'ok', message: `Successfully started indiserver with ${selectedDrivers.length} drivers: ${selectedDrivers.join(', ')}` });
                            }
                        }, 300);

                    } catch (err: any) {
                        console.error('[IndiDriverManager] Error spawning indiserver:', err);
                        resolve({ status: 'error', message: `Failed to spawn indiserver: ${err.message}` });
                    }
                }, 500);
            });
        });
    }

    public stopIndiServer(): void {
        if (this.activeFlatpakInstanceId) {
            const instanceId = this.activeFlatpakInstanceId;
            this.activeFlatpakInstanceId = null;
            console.log(`[IndiDriverManager] Stopping Flatpak indiserver instance ${instanceId}...`);
            try {
                execFileSync('flatpak', ['kill', instanceId], { timeout: 5000, stdio: 'ignore' });
            } catch (err) {
                console.error('[IndiDriverManager] Error stopping Flatpak indiserver instance:', err);
            }
        }

        if (this.activeIndiProcess) {
            console.log('[IndiDriverManager] Stopping active indiserver process...');
            try {
                this.activeIndiProcess.kill('SIGTERM');
            } catch (err) {
                console.error('[IndiDriverManager] Error killing indiserver process:', err);
            }
            this.activeIndiProcess = null;
        }
    }

    /**
     * WebSocket-TCPブリッジ of 起動・再設定
     */
    public configureBridgePort(port: number, host?: string) {
        if (host) {
            const trimmedHost = host.trim();
            this.currentTargetHost = trimmedHost === '' || trimmedHost === 'localhost' ? '127.0.0.1' : trimmedHost;
        }

        let solvedPort = port;
        // 開発環境のWeb Consoleポート(3000)やExpressサーバーポート(6002)との競合・起動不全を防ぐための安全な補正
        if (solvedPort === 3000 || solvedPort === 6002) {
            console.warn(`[IndiDriverManager] Port ${solvedPort} is restricted or busy by web servers. Overriding to safe default port 8625.`);
            solvedPort = 8625;
        }

        // 保存された設定ファイルに永続化させる
        const CONFIG_FILE = path.join(process.cwd(), 'indi_config.json');
        try {
            fs.writeFileSync(CONFIG_FILE, JSON.stringify({ port: solvedPort, host: this.currentTargetHost }), 'utf-8');
            console.log(`[IndiDriverManager] Saved configuration to ${CONFIG_FILE}: port ${solvedPort}, host ${this.currentTargetHost}`);
        } catch (e) {
            console.error('[IndiDriverManager] Failed to write config file:', e);
        }

        if (this.currentBridgePort === solvedPort && this.bridgeWsServer) {
            console.log(`[IndiDriverManager] Bridge already running on port ${solvedPort} targeting ${this.currentTargetHost}, skipping allocation.`);
            return;
        }

        console.log(`[IndiDriverManager] Reconfiguring WebSocket-TCP Bridge to port: ${solvedPort} targeting ${this.currentTargetHost}`);
        
        // 既存の WebSocket サーバーを安全に閉じる
        if (this.bridgeWsServer) {
            try {
                this.bridgeWsServer.close(() => {
                    console.log('[IndiDriverManager] Previous WebSocket Bridge shut down successfully.');
                });
            } catch (e) {
                console.error('[IndiDriverManager] Error closing previous WS server:', e);
            }
            this.bridgeWsServer = null;
        }

        this.currentBridgePort = solvedPort;
        this.scanAndSaveDrivers(); // XMLをスキャンしてドライバキャッシュを保存

        try {
            // 新たな WebSocket サーバーをバインド
            const wsServer = new WebSocketServer({ port: this.currentBridgePort, host: '0.0.0.0' });
            this.bridgeWsServer = wsServer;
            
            console.log(`[IndiDriverManager] WebSocket-TCP Bridge listening on ws://0.0.0.0:${this.currentBridgePort} proxying to ${this.currentTargetHost}:7624`);

            wsServer.on('error', (err: any) => {
                console.error(`[IndiDriverManager] WebSocket Bridge Server Error on port ${this.currentBridgePort}:`, err);
            });

            wsServer.on('connection', (wsClient: WebSocket) => {
                console.log(`[IndiBridge] Browser WebSocket client linked. Opening TCP socket connection to ${this.currentTargetHost}:7624...`);

                // TCPソケットで実際の INDIサーバ(TCP 7624)へ接続を中継する
                const tcpSocket = net.createConnection({ host: this.currentTargetHost, port: 7624 }, () => {
                    console.log(`[IndiBridge] Connected successfully to INDI TCP Server (${this.currentTargetHost}:7624).`);
                });

                // プロセス破壊を防ぐ重大なエラーハンドリング
                tcpSocket.on('error', (err: any) => {
                    console.error(`[IndiBridge] TCP Socket Error on ${this.currentTargetHost}:7624:`, err.message);
                    wsClient.close();
                });

                // WebSocket -> TCP
                wsClient.on('message', (message: any, isBinary: boolean) => {
                    if (tcpSocket.writable) {
                        tcpSocket.write(message);
                    }
                });

                // TCP -> WebSocket
                tcpSocket.on('data', (data: Buffer) => {
                    if (wsClient.readyState === WebSocket.OPEN) {
                        wsClient.send(data, { binary: true });
                    }
                });

                // クローズ、エラー連動処理
                wsClient.on('close', () => {
                    console.log(`[IndiBridge] Browser WS Client disconnected.`);
                    tcpSocket.destroy();
                });

                wsClient.on('error', (err) => {
                    console.error('[IndiBridge] Browser WS Error:', err.message);
                    tcpSocket.destroy();
                });

                tcpSocket.on('close', () => {
                    console.log(`[IndiBridge] INDI TCP Server connection closed.`);
                    wsClient.close();
                });
            });

        } catch (err) {
            console.error(`[IndiDriverManager] Error binding WebSocket Bridge Server to port ${this.currentBridgePort}:`, err);
        }
    }
}

/**
 * Express への API エンドポイント登録と初期バインド用
 */
export function registerIndiDriverManager(app: Application) {
    const manager = IndiDriverManager.getInstance();

    // 保管された設定ファイルを読み込む
    const CONFIG_FILE = path.join(process.cwd(), 'indi_config.json');
    let initPort = 8625;
    let initHost = '127.0.0.1';
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            const configData = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
            if (configData.port && typeof configData.port === 'number') {
                initPort = configData.port;
            }
            if (configData.host && typeof configData.host === 'string') {
                initHost = configData.host;
            }
            console.log(`[IndiDriverManager] Loaded saved startup configuration: port ${initPort}, host ${initHost}`);
        }
    } catch (e) {
        console.error('[IndiDriverManager] Error reading startup configuration:', e);
    }

    // 保存ポートまたはデフォルトポートでブリッジを常時起動
    manager.configureBridgePort(initPort, initHost);

    // 1. 利用可能なドライバ一覧の取得 API
    app.get('/api/indi/drivers', (req: Request, res: Response) => {
        try {
            const drivers = manager.getAvailableDrivers();
            res.json({ status: 'ok', drivers });
        } catch (error: any) {
            res.status(500).json({ status: 'error', message: error.message });
        }
    });

    // 2. ドライバの一括起動&停止 API
    app.post('/api/indi/start', async (req: Request, res: Response) => {
        try {
            const { drivers } = req.body;
            if (!Array.isArray(drivers)) {
                return res.status(400).json({ status: 'error', message: 'drivers parameter must be an array of binary strings.' });
            }

            const result = await manager.startIndiServer(drivers);
            res.json(result);
        } catch (error: any) {
            res.status(500).json({ status: 'error', message: error.message });
        }
    });

    // 3. 中継ポートの再バインド API
    app.post('/api/indi/configure-port', (req: Request, res: Response) => {
        try {
            const { port, host } = req.body;
            if (!port || typeof port !== 'number') {
                return res.status(400).json({ status: 'error', message: 'port parameter is required as a number.' });
            }

            manager.configureBridgePort(port, host);
            res.json({ status: 'ok', message: `Bridge configured on port ${port} target to ${host || 'default'}` });
        } catch (error: any) {
            res.status(500).json({ status: 'error', message: error.message });
        }
    });
}
