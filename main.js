const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Notification, Tray, Menu } = require('electron');

if (process.platform === 'win32') {
    app.setAppUserModelId('com.saveify.app');
}

// Optimize memory usage without starving Chromium/V8 renderer heap
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=512 --expose-gc');
app.commandLine.appendSwitch('disable-speech-api');
app.commandLine.appendSwitch('disable-dev-shm-usage');
app.commandLine.appendSwitch('disable-gpu-program-cache');

const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const { exec, spawn } = require('child_process');
const DownloadEngine = require('./download-engine');
const YtDlpDownloader = require('./yt-dlp-downloader');
const settingsManager = require('./settings-manager');
const MediaConverter = require('./converter');
const UniversalExtractor = require('./universal-extractor');

let mainWindow = null;
let authWindow = null;
let progressWindows = {}; // keyed by download id
let activeConverters = {}; // keyed by download id
let downloads = [];
let localServer = null;
const dbPath = path.join(app.getPath('userData'), 'downloads_db.json');

let tray = null;
let isQuitting = false;
let hasShownMinimizeNotification = false;

function getPermanentMachineId() {
    const crypto = require('crypto');
    const os = require('os');
    const { execFileSync } = require('child_process');

    let rawParts = [];
    rawParts.push(process.platform || os.platform());
    rawParts.push(process.arch || os.arch());

    // Prefer permanent OS MachineGuid on Windows so VPN/Wi-Fi/Hotspot MAC changes never trigger false 2nd-PC lockouts
    let machineGuid = '';
    if (process.platform === 'win32') {
        try {
            const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
                encoding: 'utf8',
                timeout: 2000,
                windowsHide: true
            });
            const m = out.match(/MachineGuid\s+REG_\w+\s+([A-Za-z0-9-]+)/);
            if (m && m[1]) machineGuid = m[1].trim();
        } catch (e) {}
    }

    if (machineGuid) {
        rawParts.push(machineGuid);
    } else {
        rawParts.push(os.hostname() || process.env.COMPUTERNAME || '');
        rawParts.push(os.homedir() || '');
        try {
            const cpus = os.cpus();
            if (cpus && cpus.length) {
                rawParts.push(cpus[0].model || '');
                rawParts.push(cpus.length.toString());
            }
        } catch (e) {}
    }

    const combinedRaw = rawParts.join('|');
    const hash = crypto.createHash('sha256').update(`saveify_hwid_v4_${combinedRaw}`).digest('hex');
    return `${hash.substring(0, 8)}-${hash.substring(8, 12)}-${hash.substring(12, 16)}-${hash.substring(16, 20)}-${hash.substring(20, 32)}`;
}

let settings = settingsManager.load();
settings.deviceId = getPermanentMachineId();
settingsManager.save(settings);

let licenseStatus = {
    status: 'free', // 'free', 'active', 'expired', 'device_limit'
    limits: {
        maxSegments: 32,
        maxSpeedBytes: 0 // Uncapped
    }
};

const BACKEND_URL = "https://saveify-backend.mirajroonjha.workers.dev"; // Cloudflare Workers subdomain

async function safeFetch(targetUrl, options = {}, retries = 2) {
    const fallbackIps = ['104.21.60.77', '172.67.180.120', '104.16.249.249', '104.18.2.161'];
    
    // Attempt 1: Standard fetch with 4-second AbortController timeout
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const res = await fetch(targetUrl, { ...options, signal: controller.signal });
        clearTimeout(timer);
        return res;
    } catch (e) {
        console.warn('[safeFetch] Default fetch failed/timed out, switching to unblocked Cloudflare IP pool:', e.message);
    }

    // Attempt 2: Fallback via unblocked Cloudflare Edge IPs using native https module
    const https = require('https');
    const urlMod = require('url');
    const parsed = urlMod.parse(targetUrl);
    const method = (options.method || 'GET').toUpperCase();
    const reqHeaders = { ...(options.headers || {}), 'Host': parsed.hostname };
    const bodyData = options.body || null;

    for (const ip of fallbackIps) {
        try {
            const resData = await new Promise((resolve, reject) => {
                const req = https.request({
                    hostname: ip,
                    port: 443,
                    path: parsed.path,
                    method: method,
                    headers: reqHeaders,
                    servername: parsed.hostname,
                    timeout: 4000
                }, (res) => {
                    let body = '';
                    res.on('data', chunk => body += chunk);
                    res.on('end', () => resolve({ statusCode: res.statusCode, body }));
                });

                req.on('error', err => reject(err));
                req.on('timeout', () => { req.destroy(); reject(new Error('IP Timeout')); });
                if (bodyData) req.write(bodyData);
                req.end();
            });

            return {
                ok: resData.statusCode >= 200 && resData.statusCode < 300,
                status: resData.statusCode,
                json: async () => JSON.parse(resData.body),
                text: async () => resData.body
            };
        } catch (ipErr) {
            console.warn(`[safeFetch] IP ${ip} failed:`, ipErr.message);
        }
    }

    throw new Error('Could not connect to authentication server across all network routes.');
}

async function verifyLicenseStatus() {
    if (!settings.authToken) return { success: false, status: 'unauthorized', message: 'Auth token missing' };
    if (!settings.deviceId) {
        settings.deviceId = getPermanentMachineId();
        settingsManager.save(settings);
    }


    
    try {
        const response = await safeFetch(`${BACKEND_URL}/api/license/verify`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${settings.authToken}`
            },
            body: JSON.stringify({ deviceId: settings.deviceId })
        });
        
        if (!response.ok) {
            return { success: false, status: 'error', message: 'License server returned an error.' };
        }
        
        const data = await response.json();
        return data;
    } catch (e) {
        console.error('License verification failed:', e);
        // Offline mode fallback: safe local limits (1 PC Free tier - uncapped)
        return { 
            success: true, 
            status: 'free', 
            limits: { maxSegments: 32, maxSpeedBytes: 0 } 
        };
    }
}

// Queue and Bandwidth Management Helpers
function processQueue() {
    if (!settings.queueEnabled) return;
    
    // Count active downloads
    const activeCount = downloads.filter(d => d.status === 'downloading' || d.status === 'connecting').length;
    const slotsAvailable = settings.maxConcurrentDownloads - activeCount;
    
    if (slotsAvailable <= 0) return;
    
    // Find next queued/idle downloads (oldest first, so reverse the unshifted list)
    const queuedItems = downloads.filter(d => d.status === 'queued' || d.status === 'idle').reverse();
    
    for (let i = 0; i < Math.min(slotsAvailable, queuedItems.length); i++) {
        const item = queuedItems[i];
        console.log(`[Queue] Auto-starting queued download: ${item.filename}`);
        startDownload(item);
    }
}

function updateActiveDownloadLimits() {
    const activeDownloads = Object.values(activeEngines);
    const activeCount = activeDownloads.length;
    
    if (activeCount === 0) return;
    
    // Check if we have Free-tier bandwidth limitations
    const isTrialLimit = licenseStatus && (licenseStatus.status === 'free' || licenseStatus.status === 'trial');
    const trialSpeedLimit = isTrialLimit && licenseStatus.limits ? licenseStatus.limits.maxSpeedBytes : null;
    
    if (settings.speedLimitEnabled && settings.maxSpeedLimit > 0) {
        // Convert KB/s to Bytes/s
        const totalLimitBytes = settings.maxSpeedLimit * 1024;
        let limitPerDownload = Math.floor(totalLimitBytes / activeCount);
        
        // Trial limit applies if it is lower!
        if (trialSpeedLimit) {
            const trialLimitPerDownload = Math.floor(trialSpeedLimit / activeCount);
            limitPerDownload = Math.min(limitPerDownload, trialLimitPerDownload);
        }
        
        activeDownloads.forEach(engine => {
            if (typeof engine.setSpeedLimit === 'function') {
                engine.setSpeedLimit(limitPerDownload);
            }
        });
    } else if (trialSpeedLimit) {
        // Enforce trial speed limit even if user speed limit is disabled!
        const limitPerDownload = Math.floor(trialSpeedLimit / activeCount);
        activeDownloads.forEach(engine => {
            if (typeof engine.setSpeedLimit === 'function') {
                engine.setSpeedLimit(limitPerDownload);
            }
        });
    } else {
        // No limit
        activeDownloads.forEach(engine => {
            if (typeof engine.setSpeedLimit === 'function') {
                engine.setSpeedLimit(null);
            }
        });
    }
}

// Scheduler checking routine
let schedulerInterval = null;
function startSchedulerRoutine() {
    if (schedulerInterval) clearInterval(schedulerInterval);
    
    schedulerInterval = setInterval(() => {
        if (!settings.schedulerEnabled) return;
        
        const now = new Date();
        const currentHrsMins = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        
        if (currentHrsMins === settings.schedulerStart) {
            console.log('[Scheduler] Triggering start action...');
            let triggeredAny = false;
            downloads.forEach(d => {
                if (d.status === 'queued' || d.status === 'paused' || d.status === 'idle') {
                    if (settings.queueEnabled) {
                        d.status = 'queued';
                    } else {
                        startDownload(d);
                        triggeredAny = true;
                    }
                }
            });
            if (settings.queueEnabled) {
                processQueue();
                triggeredAny = true;
            }
            if (triggeredAny) {
                saveDownloads();
                broadcast('download-list-updated', downloads);
            }
        } else if (currentHrsMins === settings.schedulerStop) {
            console.log(`[Scheduler] Triggering stop action (${settings.schedulerAction})...`);
            if (settings.schedulerAction === 'pause') {
                Object.keys(activeEngines).forEach(id => {
                    const engine = activeEngines[id];
                    if (engine) engine.pause();
                });
            } else if (settings.schedulerAction === 'exit') {
                app.quit();
            }
        }
    }, 30000); // Check every 30 seconds
}

// Clipboard Monitoring
let clipboardInterval = null;
let lastClipboardText = '';
function startClipboardMonitor() {
    if (clipboardInterval) clearInterval(clipboardInterval);
    
    try {
        lastClipboardText = clipboard.readText();
    } catch (e) {}

    clipboardInterval = setInterval(() => {
        if (!settings.clipboardMonitorEnabled) return;
        
        try {
            const currentText = clipboard.readText().trim();
            if (currentText && currentText !== lastClipboardText) {
                lastClipboardText = currentText;
                
                if (currentText.startsWith('http://') || currentText.startsWith('https://')) {
                    const pathLower = currentText.toLowerCase();
                    const commonExtensions = [
                        'zip', 'rar', '7z', 'tar', 'gz', 
                        'mp3', 'wav', 'aac', 'flac', 'ogg', 'm4a', 'wma',
                        'mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv',
                        'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'epub',
                        'exe', 'msi', 'apk', 'dmg', 'bat',
                        'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg'
                    ];
                    
                    const cleanUrl = pathLower.split('?')[0].split('#')[0];
                    const ext = cleanUrl.substring(cleanUrl.lastIndexOf('.') + 1);
                    
                    if (commonExtensions.includes(ext)) {
                        console.log(`[Clipboard] Downloadable URL detected: ${currentText}`);
                        if (mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('clipboard-url-detected', currentText);
                        }
                    }
                }
            }
        } catch (e) {
            console.error('Failed reading clipboard:', e);
        }
    }, 1500);
}


// Native OS Notifications
function showNotification(title, body) {
    if (Notification.isSupported()) {
        try {
            new Notification({
                title,
                body,
                icon: path.join(__dirname, 'src', 'icon.png')
            }).show();
        } catch (e) {
            console.error('Failed to trigger OS notification:', e);
        }
    }
}

// Handle Auto-Actions when download completes (notify, sound chime, file auto-open)
function handleDownloadCompletion(download) {
    if (settings.postPlayCompleteSound !== false) {
        if (mainWindow) {
            mainWindow.webContents.send('play-completion-sound');
        }
    }
    
    if (settings.postShowNotification !== false) {
        showNotification('Download Completed', `Successfully downloaded ${download.filename}`);
    }
    
    if (settings.postOpenCompletedFile) {
        const targetPath = download.savePath;
        if (fs.existsSync(targetPath)) {
            shell.openPath(targetPath).catch(err => {
                console.error('[Auto Open] Failed to open completed file:', err);
            });
        }
    }
}

function detectCategory(filename) {
    if (!filename) return 'other';
    const ext = filename.split('.').pop().toLowerCase();
    
    // Check custom categories first
    if (settings && settings.customCategories) {
        for (const cat of settings.customCategories) {
            if (cat.extensions && cat.extensions.includes(ext)) {
                return cat.id;
            }
        }
    }
    
    if (['mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv', 'ts'].includes(ext)) {
        return 'videos';
    }
    if (['mp3', 'wav', 'aac', 'flac', 'ogg', 'm4a', 'wma'].includes(ext)) {
        return 'music';
    }
    if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) {
        return 'compressed';
    }
    if (['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'md', 'epub'].includes(ext)) {
        return 'documents';
    }
    if (['exe', 'msi', 'apk', 'dmg', 'bat'].includes(ext)) {
        return 'programs';
    }
    if (['html', 'htm', 'shtml', 'php', 'asp', 'jsp'].includes(ext)) {
        return 'webpages';
    }
    return 'other';
}

function getExtensionFromMimeType(mime) {
    if (!mime) return '';
    const cleanMime = mime.toLowerCase().trim();
    const map = {
        'application/pdf': 'pdf',
        'application/msword': 'doc',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
        'application/vnd.ms-excel': 'xls',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
        'application/vnd.ms-powerpoint': 'ppt',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
        'text/plain': 'txt',
        'text/html': 'html',
        'text/css': 'css',
        'application/json': 'json',
        'application/xml': 'xml',
        'application/zip': 'zip',
        'application/x-rar-compressed': 'rar',
        'application/x-7z-compressed': '7z',
        'application/x-tar': 'tar',
        'application/gzip': 'gz',
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/svg+xml': 'svg',
        'image/bmp': 'bmp',
        'audio/mpeg': 'mp3',
        'audio/mp3': 'mp3',
        'audio/wav': 'wav',
        'audio/aac': 'aac',
        'audio/ogg': 'ogg',
        'audio/flac': 'flac',
        'audio/m4a': 'm4a',
        'video/mp4': 'mp4',
        'video/x-matroska': 'mkv',
        'video/webm': 'webm',
        'video/avi': 'avi',
        'video/quicktime': 'mov'
    };
    return map[cleanMime] || '';
}

// Load download history from database
function loadDownloads() {
    if (fs.existsSync(dbPath)) {
        try {
            downloads = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
            // Reset speed and connecting/downloading states on start
            downloads.forEach(d => {
                d.speed = 0;
                d.timeRemaining = -1;
                if (d.status === 'downloading' || d.status === 'connecting') {
                    d.status = settings.queueEnabled ? 'queued' : 'paused';
                }
                if (!d.category) {
                    d.category = detectCategory(d.filename);
                }
            });
        } catch (e) {
            console.error('Failed to parse database', e);
            downloads = [];
        }
    } else {
        downloads = [];
    }
}

// Forced Garbage Collection helper
function runGC() {
    if (global.gc) {
        try {
            global.gc();
            console.log('[GC] Forced garbage collection completed successfully.');
        } catch (e) {
            console.error('[GC] Failed to run garbage collection:', e);
        }
    }
}

// Save download history to database
function saveDownloads() {
    try {
        fs.writeFileSync(dbPath, JSON.stringify(downloads, null, 2));
        runGC();
    } catch (e) {
        console.error('Failed to save database', e);
    }
}

// Active download engines in-memory
const activeEngines = {};

function getWindowBackgroundColor() {
    const lightThemes = ['light', 'skeuomorphic', 'neumorphic', 'flat', 'minimalist', 'neobrutalist', 'claymorphic', 'biophilic', 'vintage'];
    return settings && lightThemes.includes(settings.theme) ? '#f8fafc' : '#0b0f19';
}

function attachWindowSafetyHandlers(win, filePath, label, shouldShow = true) {
    let shown = false;
    const safeShow = () => {
        if (shown || !shouldShow || !win || win.isDestroyed()) return;
        shown = true;
        win.show();
    };

    win.once('ready-to-show', safeShow);
    // Guarantee window becomes visible even if a resource stalls
    const showFallback = setTimeout(safeShow, 1800);
    win.once('closed', () => clearTimeout(showFallback));

    let reloadAttempts = 0;
    win.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3) return;
        console.error(`[${label}] Failed to load (${errorCode}): ${errorDescription} - ${validatedURL}`);
        if (reloadAttempts < 2 && win && !win.isDestroyed()) {
            reloadAttempts++;
            setTimeout(() => {
                if (win && !win.isDestroyed()) win.loadFile(filePath);
            }, 350);
        } else {
            safeShow();
        }
    });

    win.webContents.on('render-process-gone', (event, details) => {
        console.error(`[${label}] Renderer process gone:`, details);
        if (details && details.reason !== 'clean-exit' && reloadAttempts < 2 && win && !win.isDestroyed()) {
            reloadAttempts++;
            setTimeout(() => {
                if (win && !win.isDestroyed()) win.loadFile(filePath);
            }, 350);
        }
    });
}

function createMainWindow() {
    const startHidden = process.argv.includes('--hidden');
    const htmlPath = path.join(__dirname, 'src', 'index.html');
    mainWindow = new BrowserWindow({
        width: 1240,
        height: 750,
        minWidth: 720,
        minHeight: 520,
        title: "Saveify",
        icon: path.join(__dirname, 'src', 'icon.png'),
        backgroundColor: getWindowBackgroundColor(),
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        },
        autoHideMenuBar: true
    });

    attachWindowSafetyHandlers(mainWindow, htmlPath, 'MainWindow', !startHidden);
    mainWindow.loadFile(htmlPath);

    mainWindow.on('close', (event) => {
        if (!isQuitting) {
            event.preventDefault();
            mainWindow.hide();
            runGC();
        }
    });

    mainWindow.on('minimize', () => {
        runGC();
    });

    mainWindow.on('hide', () => {
        runGC();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
        // Close all progress windows when main window is closed
        Object.values(progressWindows).forEach(win => {
            if (win && !win.isDestroyed()) win.close();
        });
        progressWindows = {};
    });
}

function createAuthWindow() {
    const htmlPath = path.join(__dirname, 'src', 'auth.html');
    authWindow = new BrowserWindow({
        width: 430,
        height: 585,
        resizable: false,
        title: "Login - Saveify",
        icon: path.join(__dirname, 'src', 'icon.png'),
        backgroundColor: '#0b0f19',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        },
        autoHideMenuBar: true
    });

    attachWindowSafetyHandlers(authWindow, htmlPath, 'AuthWindow', true);
    authWindow.loadFile(htmlPath);

    authWindow.on('closed', () => {
        authWindow = null;
    });
}

function createTray() {
    const iconPath = path.join(__dirname, 'src', 'icon.png');
    tray = new Tray(iconPath);
    
    const contextMenu = Menu.buildFromTemplate([
        { 
            label: 'Open Saveify', 
            click: () => {
                if (mainWindow) {
                    mainWindow.show();
                    mainWindow.focus();
                } else if (authWindow) {
                    authWindow.show();
                    authWindow.focus();
                }
            } 
        },
        {
            label: 'Open Customer Portal',
            click: () => {
                shell.openExternal('https://saveify.pages.dev/portal');
            }
        },
        { type: 'separator' },
        { 
            label: 'Quit', 
            click: () => {
                isQuitting = true;
                app.quit();
            } 
        }
    ]);
    
    tray.setToolTip('Saveify');
    tray.setContextMenu(contextMenu);
    
    tray.on('click', () => {
        if (mainWindow) {
            if (mainWindow.isVisible()) {
                mainWindow.focus();
            } else {
                mainWindow.show();
                mainWindow.focus();
            }
        } else if (authWindow) {
            authWindow.show();
            authWindow.focus();
        }
    });
    
    tray.on('double-click', () => {
        if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
        } else if (authWindow) {
            authWindow.show();
            authWindow.focus();
        }
    });
}

let infoWindow = null;

// Create standalone Download File Info popup window
function createInfoWindow(url = '', filename = '', quality = '', referer = '', userAgent = '', engine = '', cookies = '') {
    if (infoWindow) {
        infoWindow.focus();
        infoWindow.webContents.send('update-info', { url, filename, quality, referer, userAgent, engine, cookies });
        return;
    }

    infoWindow = new BrowserWindow({
        width: 620,
        height: 520,
        resizable: false,
        title: "Download File Info",
        icon: path.join(__dirname, 'src', 'icon.png'),
        backgroundColor: getWindowBackgroundColor(),
        parent: (mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized()) ? mainWindow : undefined,
        modal: (mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized()),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        },
        autoHideMenuBar: true
    });

    const query = { url, filename, quality, referer, userAgent, engine, cookies };
    infoWindow.loadFile(path.join(__dirname, 'src', 'info.html'), { query });

    // Focus Bypass: briefly set always on top to force on screen foreground
    infoWindow.setAlwaysOnTop(true);
    infoWindow.show();
    infoWindow.focus();
    setTimeout(() => {
        if (infoWindow) infoWindow.setAlwaysOnTop(false);
    }, 300);

    infoWindow.on('closed', () => {
        infoWindow = null;
    });
}

// Create progress dialog window for a specific download
function createProgressWindow(downloadId) {
    if (progressWindows[downloadId]) {
        progressWindows[downloadId].focus();
        return;
    }

    const download = downloads.find(d => d.id === downloadId);
    if (!download) return;

    let win = new BrowserWindow({
        width: 600,
        height: 520,
        resizable: false,
        title: `Downloading: ${download.filename}`,
        icon: path.join(__dirname, 'src', 'icon.png'),
        backgroundColor: getWindowBackgroundColor(),
        parent: mainWindow || undefined,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        },
        autoHideMenuBar: true
    });

    win.loadFile(path.join(__dirname, 'src', 'progress.html'), { query: { id: downloadId } });

    // Focus Bypass: briefly set always on top to force on screen foreground
    win.setAlwaysOnTop(true);
    win.show();
    win.focus();
    setTimeout(() => {
        if (!win.isDestroyed()) win.setAlwaysOnTop(false);
    }, 300);

    win.on('closed', () => {
        delete progressWindows[downloadId];
    });

    progressWindows[downloadId] = win;
}



let ipcServer = null;
const PIPE_PATH = process.platform === 'win32'
    ? '\\\\.\\pipe\\saveify-ipc'
    : path.join(app.getPath('temp'), 'saveify-ipc.sock');

function startIpcServer() {
    if (process.platform !== 'win32') {
        try {
            if (fs.existsSync(PIPE_PATH)) {
                fs.unlinkSync(PIPE_PATH);
            }
        } catch (e) {
            console.error('Failed to unlink socket:', e);
        }
    }

    ipcServer = net.createServer((socket) => {
        socket.on('error', (err) => {
            console.log('[IPC Socket] Handled error:', err.message);
        });
        
        let requestData = '';
        socket.on('data', (data) => {
            requestData += data.toString('utf8');
            try {
                const request = JSON.parse(requestData);
                handleIpcRequest(request, socket);
            } catch (e) {
                // If it's a complete message but invalid JSON, return error
                const trimmed = requestData.trim();
                if (trimmed.endsWith('}') || trimmed.endsWith(']')) {
                    console.error('[IPC Server] Error parsing request:', e);
                    socket.write(JSON.stringify({ error: 'Invalid IPC request format' }));
                    socket.end();
                }
            }
        });
    });

    ipcServer.on('error', (err) => {
        console.error('[IPC Server] Error:', err);
    });

    ipcServer.listen(PIPE_PATH, () => {
        console.log('[IPC Server] Secure IPC listening on:', PIPE_PATH);
    });
}

function bringMainWindowToFront() {
    if (mainWindow) {
        mainWindow.setAlwaysOnTop(true);
        mainWindow.show();
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
        mainWindow.setAlwaysOnTop(false);
    }
}

function saveSyncedBrowserCookies(netscapeCookies) {
    if (!netscapeCookies || typeof netscapeCookies !== 'string' || !netscapeCookies.includes('\t')) return;
    try {
        const cookieFile = path.join(app.getPath('userData'), 'ytdlp_cookies.txt');
        const existingLines = fs.existsSync(cookieFile)
            ? fs.readFileSync(cookieFile, 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#'))
            : [];
        const newLines = netscapeCookies.split(/\r?\n/).filter(l => l && !l.startsWith('#'));
        const isYtAuthLine = (cols) => cols.length >= 7 && cols[0].includes('youtube.com') && /^(SID|__Secure-1PSID|__Secure-3PSID|SAPISID|LOGIN_INFO)$/.test(cols[5]);
        const newHasYtAuth = newLines.some(l => isYtAuthLine(l.split('\t')));
        const map = new Map();
        for (const l of existingLines) {
            const cols = l.split('\t');
            if (cols.length >= 7) map.set(`${cols[0]}|${cols[2]}|${cols[5]}`, l);
        }
        for (const l of newLines) {
            const cols = l.split('\t');
            if (cols.length < 7) continue;
            // Preserve existing authenticated YouTube session cookies if incoming batch is logged-out
            if (!newHasYtAuth && cols[0].includes('youtube.com') && map.has(`${cols[0]}|${cols[2]}|${cols[5]}`)) {
                continue;
            }
            map.set(`${cols[0]}|${cols[2]}|${cols[5]}`, l);
        }
        const merged = ['# Netscape HTTP Cookie File', ...map.values()].join('\n') + '\n';
        fs.writeFileSync(cookieFile, merged, 'utf8');
    } catch (e) {
        console.warn('[Cookies Sync] Failed to persist Netscape cookies:', e.message);
    }
}

function handleIpcRequest(request, socket) {
    if (request.action === 'get-settings') {
        socket.write(JSON.stringify(settings));
        socket.end();
    } else if (request.action === 'grab') {
        const payload = request.payload || request;
        const { url, filename, quality, referer, userAgent, engine, cookies, netscapeCookies } = payload;
        if (netscapeCookies) saveSyncedBrowserCookies(netscapeCookies);
        if (url) {
            createInfoWindow(url, filename, quality, referer, userAgent, engine, cookies);
            socket.write(JSON.stringify({ status: 'ok' }));
        } else {
            socket.write(JSON.stringify({ error: 'URL missing' }));
        }
        socket.end();
    } else if (request.action === 'get-video-info') {
        const payload = request.payload || request;
        const { url, netscapeCookies } = payload;
        if (netscapeCookies) saveSyncedBrowserCookies(netscapeCookies);
        if (url) {
            fetchVideoFormatsAndSizes(url)
                .then(result => {
                    socket.write(JSON.stringify(result));
                    socket.end();
                })
                .catch(err => {
                    socket.write(JSON.stringify({ success: false, error: err.message }));
                    socket.end();
                });
        } else {
            socket.write(JSON.stringify({ error: 'URL missing' }));
            socket.end();
        }
        } else if (request.action === 'sync-cookies') {
        const payload = request.payload || request;
        if (payload && payload.netscapeCookies) {
            saveSyncedBrowserCookies(payload.netscapeCookies);
        }
        socket.write(JSON.stringify({ status: 'ok' }));
        socket.end();
    } else {
        socket.write(JSON.stringify({ error: 'Unknown action' }));
        socket.end();
    }
}

async function fetchVideoFormatsAndSizes(url) {
    const dummy = new YtDlpDownloader(url, 'dummy-path');
    try {
        const parsed = await dummy.fetchRawFormatsJson(url);
        if (!parsed || !parsed.formats) {
            return { success: false, error: 'No formats found' };
        }

        const videoFormats = parsed.formats.filter(f => f.vcodec !== 'none' && f.acodec === 'none');
        const audioFormats = parsed.formats.filter(f => f.acodec !== 'none' && f.vcodec === 'none');
        const combinedFormats = parsed.formats.filter(f => f.vcodec !== 'none' && f.acodec !== 'none');

        // Sort audio descending by abr
        audioFormats.sort((a, b) => (b.abr || 0) - (a.abr || 0));
        const bestAudio = audioFormats[0];
        let aSize = 0;
        if (bestAudio) {
            aSize = bestAudio.filesize || bestAudio.filesize_approx || (parsed.duration ? Math.round(parsed.duration * ((bestAudio.abr || 128) * 1000 / 8)) : 0);
        }

        const resolutions = [
            { height: 2160, quality: '2160p', label: 'MKV Video - 2160p 4K', icon: '💎' },
            { height: 1440, quality: '1440p', label: 'MKV Video - 1440p 2K', icon: '🌟' },
            { height: 1080, quality: '1080p', label: 'MP4 Video - 1080p HD', icon: '🎬' },
            { height: 720, quality: '720p', label: 'MP4 Video - 720p HD', icon: '⚡' },
            { height: 480, quality: '480p', label: 'MP4 Video - 480p', icon: '📀' },
            { height: 360, quality: '360p', label: 'MP4 Video - 360p', icon: '📱' },
            { height: 240, quality: '240p', label: 'MP4 Video - 240p', icon: '🎞️' },
            { height: 144, quality: '144p', label: 'MP4 Video - 144p', icon: '🎦' }
        ];

        const availableOptions = [];

        for (const res of resolutions) {
            const matchingVideo = videoFormats.filter(f => f.height === res.height);
            const matchingCombined = combinedFormats.filter(f => f.height === res.height);

            if (matchingVideo.length > 0) {
                matchingVideo.sort((a, b) => (b.tbr || 0) - (a.tbr || 0));
                const bestV = matchingVideo[0];
                const vSize = dummy.estimateFormatBytes(bestV, parsed.duration, res.height >= 1080 ? 3500 : (res.height >= 720 ? 1800 : 800));
                const totalSize = vSize + aSize;
                availableOptions.push({
                    quality: res.quality,
                    label: res.label,
                    icon: res.icon,
                    size: totalSize
                });
            } else if (matchingCombined.length > 0) {
                matchingCombined.sort((a, b) => (b.tbr || 0) - (a.tbr || 0));
                const bestC = matchingCombined[0];
                const totalSize = dummy.estimateFormatBytes(bestC, parsed.duration, 1200);
                availableOptions.push({
                    quality: res.quality,
                    label: res.label,
                    icon: res.icon,
                    size: totalSize
                });
            }
        }

        if (audioFormats.length > 0) {
            availableOptions.push({
                quality: 'audio',
                label: 'MP3 Audio - High Quality',
                icon: '🎵',
                size: aSize
            });
        }

        const hasSubtitles = (parsed.subtitles && Object.keys(parsed.subtitles).length > 0) ||
                             (parsed.automatic_captions && Object.keys(parsed.automatic_captions).length > 0);

        if (hasSubtitles) {
            availableOptions.push({
                quality: 'subtitles',
                label: 'SRT Subtitles Only (English/Urdu/Hindi)',
                icon: '📝',
                size: 100 * 1024
            });
        }

        return { success: true, title: parsed.title, options: availableOptions };
    } catch (e) {
        console.error('[Get Video Info] Error:', e);
        return { success: false, error: e.message };
    }
}

function setupNativeMessaging() {
    if (process.platform !== 'win32') return;

    try {
        const userDataPath = app.getPath('userData');
        const manifestPath = path.join(userDataPath, 'com.saveify.app.json');
        const batPath = path.join(userDataPath, 'saveify-native.bat');
        const hostJsPath = path.join(userDataPath, 'native-host.js');
        const exePath = app.getPath('exe');

        const escapedHostJsPath = hostJsPath.replace(/\\/g, '\\\\');

        // 1. Write native-host.js
        const hostJsContent = `
const net = require('net');
const PIPE_PATH = "\\\\\\\\.\\\\pipe\\\\saveify-ipc";

let inputBuffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
    inputBuffer = Buffer.concat([inputBuffer, chunk]);
    while (inputBuffer.length >= 4) {
        const msgLen = inputBuffer.readUInt32LE(0);
        if (inputBuffer.length >= 4 + msgLen) {
            const msgBody = inputBuffer.slice(4, 4 + msgLen).toString('utf8');
            inputBuffer = inputBuffer.slice(4 + msgLen);
            try {
                const msg = JSON.parse(msgBody);
                handleMessage(msg);
            } catch (e) {
                sendResponse({ error: 'Invalid JSON message' });
            }
        } else {
            break;
        }
    }
});

function sendResponse(msg) {
    const msgBuf = Buffer.from(JSON.stringify(msg), 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(msgBuf.length, 0);
    process.stdout.write(lenBuf);
    process.stdout.write(msgBuf);
}

function handleMessage(msg) {
    const client = net.connect(PIPE_PATH, () => {
        client.end(JSON.stringify(msg));
    });
    
    let responseData = '';
    client.on('data', (data) => {
        responseData += data.toString('utf8');
    });
    
    client.on('end', () => {
        try {
            if (responseData) {
                sendResponse(JSON.parse(responseData));
            } else {
                sendResponse({ status: 'ok' });
            }
        } catch(e) {
            sendResponse({ status: 'ok', parseError: true });
        }
    });

    client.on('error', (err) => {
        sendResponse({ error: 'Desktop app is not running or socket connection failed', details: err.message });
    });
}
`;
        fs.writeFileSync(hostJsPath, hostJsContent.trim(), 'utf8');

        // 2. Write batch file
        const batContent = `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${exePath}" "${escapedHostJsPath}"`;
        fs.writeFileSync(batPath, batContent, 'utf8');

        // 3. Write manifest file
        const escapedBatPath = batPath.replace(/\\/g, '\\\\');
        const manifestContent = {
            name: "com.saveify.app",
            description: "Saveify Native Messaging Host",
            path: escapedBatPath,
            type: "stdio",
            allowed_origins: [
                "chrome-extension://knogjncfngpiihpipgfkaijjekhjfepd/",
                "chrome-extension://aaechcbgjhghnncgdhkjlddpjglfihmp/"
            ]
        };
        fs.mkdirSync(userDataPath, { recursive: true });
        fs.writeFileSync(manifestPath, JSON.stringify(manifestContent, null, 4), 'utf8');

        // 4. Register in registry for Chrome & Edge
        const { exec } = require('child_process');
        const chromeRegKey = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.saveify.app';
        const edgeRegKey = 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.saveify.app';
        
        exec(`reg add "${chromeRegKey}" /ve /t REG_SZ /d "${manifestPath}" /f`, (err) => {
            if (err) console.error('[Native Messaging] Failed Chrome reg add:', err);
            else console.log('[Native Messaging] Registered Chrome native host.');
        });
        exec(`reg add "${edgeRegKey}" /ve /t REG_SZ /d "${manifestPath}" /f`, (err) => {
            if (err) console.error('[Native Messaging] Failed Edge reg add:', err);
            else console.log('[Native Messaging] Registered Edge native host.');
        });

    } catch (e) {
        console.error('[Native Messaging] Error setting up host:', e);
    }
}


const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            mainWindow.show();
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        } else if (authWindow) {
            authWindow.show();
            authWindow.focus();
        }
    });

    app.whenReady().then(async () => {
        loadDownloads();
        
        if (!settings.authToken) {
            createAuthWindow();
        } else {
            const license = await Promise.race([
                verifyLicenseStatus(),
                new Promise(resolve => setTimeout(() => resolve({
                    success: true,
                    status: 'free',
                    limits: { maxSegments: 32, maxSpeedBytes: 0 }
                }), 7500))
            ]);
            if (license && license.status === 'unauthorized') {
                // Token is completely invalid/unauthorized -> clear and open login page
                settings.authToken = null;
                settings.authEmail = null;
                settingsManager.save(settings);
                createAuthWindow();
            } else {
                if (license) {
                    licenseStatus = {
                        status: license.status, // 'free', 'active', 'expired', 'device_limit'
                        limits: license.limits || { maxSegments: 32, maxSpeedBytes: 0 }
                    };
                }
                createMainWindow();
                if (license && license.success === false && mainWindow) {
                    mainWindow.webContents.once('did-finish-load', () => {
                        broadcast('license-status-locked', {
                            message: license.message,
                            status: license.status,
                            can_downgrade_free: !!license.can_downgrade_free
                        });
                    });
                }
            }
        }
        
        startIpcServer();
        setupNativeMessaging();
        startSchedulerRoutine();
        startClipboardMonitor();
        createTray();

        // Enable auto-start on Windows/Mac boot (production only)
        if (app.isPackaged) {
            try {
                app.setLoginItemSettings({
                    openAtLogin: true,
                    path: app.getPath('exe'),
                    args: ['--hidden']
                });
            } catch (e) {
                console.error('Failed to set login item settings:', e);
            }
        } else {
            // Clean up dev-mode startup settings so they don't pop up on PC boot
            try {
                app.setLoginItemSettings({
                    openAtLogin: false,
                    path: app.getPath('exe')
                });
            } catch (e) {
                console.error('Failed to clear dev login item settings:', e);
            }

            // Deep clean dev-mode registry startup keys to prevent electron.exe showing on boot
            if (process.platform === 'win32') {
                const { exec } = require('child_process');
                const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
                const valueNames = ['electron.app.Saveify', 'electron.app.saveify', 'Saveify', 'saveify', 'electron.app.Apna Dowanloader', 'electron.app.apna-downloader', 'Apna Dowanloader', 'apna-downloader'];
                
                valueNames.forEach(valName => {
                    exec(`reg query "${runKey}" /v "${valName}"`, (err, stdout, stderr) => {
                        if (!err && stdout) {
                            if (stdout.toLowerCase().includes('electron.exe') || stdout.toLowerCase().includes('node_modules')) {
                                console.log(`[Startup Cleanup] Deleting dev startup registry value: ${valName}`);
                                exec(`reg delete "${runKey}" /v "${valName}" /f`, (delErr) => {
                                    if (delErr) console.error(`Failed to delete registry value ${valName}:`, delErr);
                                });
                            }
                        }
                    });
                });
            }
        }


        if (settings.queueEnabled) {
            processQueue();
        }

        // Silent background yt-dlp engine update check (at most once per 12h)
        setTimeout(async () => {
            try {
                const now = Date.now();
                const lastCheck = settings.lastYtdlpUpdateCheck || 0;
                if (now - lastCheck < 12 * 60 * 60 * 1000) return;
                settings.lastYtdlpUpdateCheck = now;
                settingsManager.save(settings);
                const updater = new YtDlpDownloader('dummy-url', 'dummy-path');
                const res = await updater.checkAndUpdateEngine();
                if (res && res.updated) {
                    console.log(`[Engine Auto-Update] yt-dlp updated to ${res.currentVersion}`);
                    broadcast('ytdlp-update-progress', { status: 'updated', version: res.currentVersion, percent: 100 });
                }
            } catch (err) {
                console.warn('[Engine Auto-Update] Background check skipped:', err.message);
            }
        }, 12000);

        app.on('activate', () => {
            if (mainWindow) {
                mainWindow.show();
            } else if (BrowserWindow.getAllWindows().length === 0) {
                createMainWindow();
            }
        });
    });
}

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

// Clean up all downloads and IPC server on quit
app.on('will-quit', () => {
    Object.values(activeEngines).forEach(engine => {
        engine.cleanup();
    });
    if (ipcServer) {
        ipcServer.close();
    }
    if (process.platform !== 'win32') {
        try {
            if (fs.existsSync(PIPE_PATH)) {
                fs.unlinkSync(PIPE_PATH);
            }
        } catch (e) {}
    }
});

ipcMain.handle('open-info-window', (event, data = {}) => {
    createInfoWindow(data.url, data.filename, data.quality, data.referer, data.userAgent, data.engine);
});

// 0a. Settings getters/setters
ipcMain.handle('get-settings', () => {
    return settings;
});

ipcMain.handle('save-settings', (event, newSettings) => {
    const prevQueueEnabled = settings.queueEnabled;
    settings = settingsManager.save(newSettings);
    
    // Apply speed limits dynamically
    updateActiveDownloadLimits();
    
    // Apply scheduler changes
    startSchedulerRoutine();
    
    // Apply clipboard monitor changes
    startClipboardMonitor();
    
    // If queue was enabled, check if we should trigger downloads
    if (settings.queueEnabled && !prevQueueEnabled) {
        processQueue();
    }
    
    return settings;
});

ipcMain.handle('reset-settings', () => {
    settings = settingsManager.reset();
    updateActiveDownloadLimits();
    startSchedulerRoutine();
    startClipboardMonitor();
    if (mainWindow) {
        mainWindow.webContents.send('settings-updated', settings);
    }
    return settings;
});

ipcMain.handle('submit-auth', async (event, { mode, payload }) => {
    const endpoints = {
        login: '/api/auth/login',
        register: '/api/auth/register',
        'reset-request': '/api/auth/reset-password/request',
        'reset-verify': '/api/auth/reset-password/verify'
    };
    const endpoint = endpoints[mode] || '/api/auth/login';
    try {
        const response = await safeFetch(`${BACKEND_URL}${endpoint}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        const data = await response.json();
        return { ok: response.ok, status: response.status, data };
    } catch (e) {
        console.error('Submit auth failed:', e);
        return { ok: false, status: 500, error: 'Could not connect to authentication server. Please check internet connection.' };
    }
});

ipcMain.handle('save-auth-token', (event, { token, email }) => {
    settings.authToken = token;
    settings.authEmail = email;
    settingsManager.save(settings);

    createMainWindow();

    if (authWindow) {
        authWindow.destroy();
        authWindow = null;
    }
    return { success: true };
});

ipcMain.handle('logout-user', () => {
    settings.authToken = null;
    settings.authEmail = null;
    settingsManager.save(settings);

    createAuthWindow();

    if (mainWindow) {
        mainWindow.destroy();
        mainWindow = null;
    }
    return { success: true };
});

ipcMain.handle('open-external', (event, url) => {
    require('electron').shell.openExternal(url);
    return { success: true };
});

ipcMain.handle('get-subscription-details', async () => {
    if (!settings.authToken) return { success: false, error: 'Not logged in' };
    
    try {
        const response = await safeFetch(`${BACKEND_URL}/api/portal/subscription`, {
            headers: {
                'Authorization': `Bearer ${settings.authToken}`
            }
        });
        if (!response.ok) {
            return { success: false, error: `Server error: ${response.status}` };
        }
        const data = await response.json();
        if (data.success) {
            data.currentDeviceId = settings.deviceId;
        }
        return data;
    } catch(e) {
        console.error('Failed to get subscription details:', e);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('unbind-device-slot', async (event, deviceId) => {
    if (!settings.authToken) return { success: false, error: 'Not logged in' };
    
    try {
        const response = await safeFetch(`${BACKEND_URL}/api/portal/device/unbind`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${settings.authToken}`
            },
            body: JSON.stringify({ deviceId })
        });
        if (!response.ok) {
            return { success: false, error: `Server error: ${response.status}` };
        }
        const data = await response.json();
        return data;
    } catch(e) {
        console.error('Failed to unbind device:', e);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('activate-free-trial', async () => {
    if (!settings.authToken) return { success: false, error: 'Not logged in' };
    
    try {
        const response = await safeFetch(`${BACKEND_URL}/api/portal/start-trial`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${settings.authToken}`
            }
        });
        if (!response.ok) {
            return { success: false, error: `Server error: ${response.status}` };
        }
        const data = await response.json();
        if (data.success) {
            const verify = await verifyLicenseStatus();
            if (verify) {
                licenseStatus = {
                    status: verify.status,
                    limits: verify.limits || { maxSegments: 32, maxSpeedBytes: 0 }
                };
            }
        }
        return data;
    } catch(e) {
        console.error('Failed to activate free trial:', e);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('downgrade-to-free', async () => {
    if (!settings.authToken) return { success: false, error: 'Not logged in' };

    try {
        const response = await safeFetch(`${BACKEND_URL}/api/portal/downgrade-free`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${settings.authToken}`
            }
        });
        const data = await response.json().catch(() => ({ success: false, error: `Server error: ${response.status}` }));
        if (response.ok && data.success) {
            const verify = await verifyLicenseStatus();
            if (verify) {
                licenseStatus = {
                    status: verify.status,
                    limits: verify.limits || { maxSegments: 32, maxSpeedBytes: 0 }
                };
            }
        }
        return data;
    } catch (e) {
        console.error('Failed to downgrade to free plan:', e);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('start-google-auth', async () => {
    const http = require('http');
    const url = require('url');
    const { shell } = require('electron');

    const PORT = 48329;
    const GOOGLE_CLIENT_ID = "732595466975-kvoo3oio590k54bse7jhhu5pmctp7u1g.apps.googleusercontent.com";
    const REDIRECT_URI = `http://127.0.0.1:${PORT}/oauth/callback`;

    return new Promise((resolve) => {
        let server;
        
        server = http.createServer(async (req, res) => {
            const parsedUrl = url.parse(req.url, true);
            if (parsedUrl.pathname === '/oauth/callback') {
                const code = parsedUrl.query.code;
                
                if (code) {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end(`
                        <html>
                        <body style="font-family: sans-serif; text-align: center; padding-top: 50px; background-color: #0b0f19; color: #f3f4f6;">
                            <h2 style="color: #10b981;">Authentication Successful!</h2>
                            <p>You have signed in successfully. You can close this tab and return to Saveify.</p>
                            <script>setTimeout(() => window.close(), 3000);</script>
                        </body>
                        </html>
                    `);
                    
                    server.close();

                    try {
                        const backendResponse = await safeFetch(`${BACKEND_URL}/api/auth/google`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ code })
                        });
                        
                        const data = await backendResponse.json();
                        resolve(data);
                    } catch(err) {
                        resolve({ success: false, error: `Backend verification failed: ${err.message}` });
                    }
                } else {
                    res.writeHead(400, { 'Content-Type': 'text/html' });
                    res.end('<h2>Authentication Failed: Code missing</h2>');
                    server.close();
                    resolve({ success: false, error: 'Google OAuth code missing from callback' });
                }
            } else {
                res.writeHead(404);
                res.end();
            }
        });

        server.listen(PORT, '127.0.0.1', () => {
            const googleAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?` + 
                new URLSearchParams({
                    client_id: GOOGLE_CLIENT_ID,
                    redirect_uri: REDIRECT_URI,
                    response_type: 'code',
                    scope: 'email profile',
                    access_type: 'online',
                    prompt: 'select_account'
                }).toString();
                
            shell.openExternal(googleAuthUrl);
        });

        setTimeout(() => {
            try {
                server.close();
            } catch(e) {}
            resolve({ success: false, error: 'Authentication request timed out. Please try again.' });
        }, 120000);
    });
});

ipcMain.handle('start-queue', () => {
    console.log('[Queue] Manual Start Queue triggered');
    
    let updatedAny = false;
    downloads.forEach(d => {
        if (d.status === 'paused' || d.status === 'failed' || d.status === 'idle') {
            d.status = 'queued';
            updatedAny = true;
        }
    });
    
    if (updatedAny) {
        saveDownloads();
    }
    
    settings.queueEnabled = true;
    settingsManager.save(settings);
    
    processQueue();
    
    broadcast('download-list-updated', downloads);
    broadcast('settings-updated', settings);
    
    return { success: true };
});

ipcMain.handle('stop-queue', () => {
    console.log('[Queue] Manual Stop Queue triggered');
    
    downloads.forEach(d => {
        if (d.status === 'downloading' || d.status === 'connecting') {
            const engine = activeEngines[d.id];
            if (engine) {
                engine.pause();
            } else {
                d.status = 'paused';
            }
        } else if (d.status === 'queued') {
            d.status = 'paused';
        }
    });
    
    saveDownloads();
    
    broadcast('download-list-updated', downloads);
    return { success: true };
});


// 1. Select Folder dialog
ipcMain.handle('select-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory']
    });
    if (result.canceled) {
        return null;
    } else {
        return result.filePaths[0];
    }
});

// 1b. Get default download directories based on user home
ipcMain.handle('get-default-download-dirs', () => {
    const baseDownloads = app.getPath('downloads');
    return {
        videos: path.join(baseDownloads, 'Videos'),
        music: path.join(baseDownloads, 'Music'),
        compressed: path.join(baseDownloads, 'Compressed'),
        documents: path.join(baseDownloads, 'Documents'),
        programs: path.join(baseDownloads, 'Programs'),
        webpages: path.join(baseDownloads, 'Web Pages'),
        other: baseDownloads
    };
});

// 2. Get Downloads list
ipcMain.handle('get-downloads', () => {
    return downloads;
});

// 3. Add Download
ipcMain.handle('add-download', async (event, { url, savePath, numConnections, quality, downloadLater, referer, userAgent, engine, silent, downloadSubtitles, cookies, totalSize }) => {
    let finalSavePath = savePath;
    if (url.startsWith('data:')) {
        const matches = url.match(/^data:([^;]+);/);
        if (matches) {
            const mimeType = matches[1];
            const currentExt = path.extname(finalSavePath);
            if (!currentExt) {
                const targetExt = getExtensionFromMimeType(mimeType);
                if (targetExt) {
                    finalSavePath = finalSavePath + '.' + targetExt;
                }
            }
        }
    }
    const filename = path.basename(finalSavePath);
    const dir = path.dirname(finalSavePath);
    try {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    } catch (e) {
        console.error('Failed to create directory', e);
    }
    const downloadId = Date.now().toString();

    let initialSize = totalSize || 0;
    if (!initialSize && url.startsWith('data:')) {
        const base64Idx = url.indexOf(';base64,');
        if (base64Idx !== -1) {
            const base64Str = url.substring(base64Idx + 8);
            initialSize = Math.floor(base64Str.length * (3 / 4)) - (base64Str.endsWith('==') ? 2 : (base64Str.endsWith('=') ? 1 : 0));
        }
    }

    const newDownload = {
        id: downloadId,
        url: url,
        savePath: finalSavePath,
        filename: filename,
        totalSize: initialSize,
        downloaded: 0,
        status: 'idle',
        speed: 0,
        timeRemaining: -1,
        numConnections: numConnections || 8,
        quality: quality || null,
        referer: referer || null,
        userAgent: userAgent || null,
        cookies: cookies || null,
        engine: engine || null,
        category: detectCategory(filename),
        dateAdded: new Date().toISOString(),
        downloadSubtitles: !!downloadSubtitles
    };

    downloads.unshift(newDownload); // Add to beginning
    saveDownloads();

    if (mainWindow) {
        mainWindow.webContents.send('download-list-updated', downloads);
    }

    // Fetch size asynchronously in the background if not already resolved
    if (!url.startsWith('data:') && !initialSize) {
        fetchMediaSizeHelper(url, quality, 0, { cookies, referer, userAgent }).then(res => {
            if (res && res.success && res.size > 0) {
                const item = downloads.find(d => d.id === downloadId);
                if (item) {
                    item.totalSize = res.size;
                    saveDownloads();
                    if (mainWindow) {
                        mainWindow.webContents.send('download-list-updated', downloads);
                    }
                }
            }
        }).catch(err => {
            console.error('[Add Download] Background size pre-fetch failed:', err);
        });
    }

    if (!downloadLater) {
        if (settings.queueEnabled) {
            newDownload.status = 'queued';
            saveDownloads();
            if (mainWindow) {
                mainWindow.webContents.send('download-list-updated', downloads);
            }
            processQueue();
        } else {
            if (!silent) {
                // Open progress window automatically for this download
                createProgressWindow(downloadId);
            }

            // Auto-start download
            startDownload(newDownload);
        }
    }

    return newDownload;
});

// 4. Pause Download
ipcMain.handle('pause-download', (event, id) => {
    const engine = activeEngines[id];
    if (engine) {
        engine.pause();
    }
});

// 5. Resume Download
ipcMain.handle('resume-download', (event, id) => {
    const download = downloads.find(d => d.id === id);
    if (download) {
        createProgressWindow(id);
        if (download.status !== 'downloading') {
            startDownload(download, true);
        }
    }
});

// 6. Cancel / Delete Download
ipcMain.handle('cancel-download', (event, { id, deleteFile }) => {
    const engine = activeEngines[id];
    if (engine) {
        engine.cancel();
        delete activeEngines[id];
    }

    const download = downloads.find(d => d.id === id);
    if (download) {
        // Delete meta path
        const metaPath = download.savePath + '.meta';
        try { if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath); } catch(e) {}
        
        // Delete main file if explicitly requested OR if the download was incomplete
        if (deleteFile || download.status !== 'completed') {
            try {
                if (fs.existsSync(download.savePath)) {
                    fs.unlinkSync(download.savePath);
                }
            } catch(e) {
                console.error('[Cancel Download] Failed to delete file:', e);
            }
        }
    }

    // Remove from database
    downloads = downloads.filter(d => d.id !== id);
    saveDownloads();

    if (mainWindow) {
        mainWindow.webContents.send('download-list-updated', downloads);
    }

    // Close progress window if open
    const win = progressWindows[id];
    if (win && !win.isDestroyed()) {
        win.close();
    }
});

// 7. Open File
ipcMain.handle('open-file', async (event, filePath) => {
    let targetPath = filePath;
    if (!fs.existsSync(targetPath)) {
        const dir = path.dirname(filePath);
        const ext = path.extname(filePath);
        const baseName = path.basename(filePath, ext);
        if (fs.existsSync(dir)) {
            const files = fs.readdirSync(dir);
            const matchFile = files.find(f => {
                const fExt = path.extname(f).toLowerCase();
                const fBase = path.basename(f, fExt);
                
                if (fBase === baseName) return true;
                
                // Loose match for yt-dlp sanitized filenames (e.g. video_title [video_id])
                const sanitize = (s) => s.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
                const cleanFBase = sanitize(fBase);
                const cleanBaseName = sanitize(baseName);
                
                return cleanFBase === cleanBaseName || cleanFBase.startsWith(cleanBaseName) || cleanBaseName.startsWith(cleanFBase);
            });
            if (matchFile) {
                targetPath = path.join(dir, matchFile);
                console.log(`[Open File] Resolved alternative path: ${targetPath}`);
            }
        }
    }

    if (!fs.existsSync(targetPath)) {
        return { success: false, error: 'FileNotFound', path: filePath };
    }

    try {
        const err = await shell.openPath(targetPath);
        if (!err) {
            return { success: true };
        }
        
        console.warn(`[Open File] shell.openPath failed with: "${err}". Trying fallback...`);
        
        // Fallback using native command spawn
        const escapedPath = targetPath.replace(/"/g, '\\"');
        let cmd = '';
        if (process.platform === 'win32') {
            cmd = `start "" "${escapedPath}"`;
        } else if (process.platform === 'darwin') {
            cmd = `open "${escapedPath}"`;
        } else {
            cmd = `xdg-open "${escapedPath}"`;
        }
        
        return new Promise((resolve) => {
            exec(cmd, (execErr) => {
                if (execErr) {
                    console.error('[Open File] Fallback execution failed:', execErr);
                    resolve({ success: false, error: 'LaunchFailed', details: err });
                } else {
                    console.log('[Open File] Fallback opened file successfully.');
                    resolve({ success: true });
                }
            });
        });
    } catch (e) {
        console.error('[Open File] Exception opening path:', e);
        return { success: false, error: 'Exception', details: e.message };
    }
});

// 8. Open Folder (Show in folder)
ipcMain.handle('open-folder', async (event, filePath) => {
    if (fs.existsSync(filePath)) {
        shell.showItemInFolder(filePath);
        return true;
    } else {
        const dir = path.dirname(filePath);
        if (fs.existsSync(dir)) {
            shell.openPath(dir);
            return true;
        }
    }
    return false;
});

// 9. Resize Progress Window
ipcMain.handle('resize-progress-window', (event, { id, width, height }) => {
    const win = progressWindows[id];
    if (win && !win.isDestroyed()) {
        win.setContentSize(width, height);
    }
});

// 10. Minimize Progress Window
ipcMain.handle('minimize-progress-window', (event, id) => {
    const win = progressWindows[id];
    if (win && !win.isDestroyed()) {
        win.minimize();
    }
});

// 11. Check Engines
ipcMain.handle('check-engines', async () => {
    return new Promise((resolve) => {
        const downloader = new YtDlpDownloader('dummy-url', 'dummy-path');
        
        // Forward progress events
        const onProgress = (data) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('engine-progress', data);
            }
        };
        downloader.on('progress', onProgress);

        (async () => {
            try {
                await downloader.ensureBinary();
                await downloader.ensureFfmpeg();
            } catch (err) {
                console.error('[Check Engines] Error:', err);
            } finally {
                downloader.removeListener('progress', onProgress);
                resolve();
            }
        })();
    });
});

ipcMain.handle('get-ytdlp-version', async () => {
    try {
        const downloader = new YtDlpDownloader('dummy-url', 'dummy-path');
        return { success: true, version: downloader.getInstalledVersion() || 'Unknown' };
    } catch (e) {
        return { success: false, version: 'Unknown', error: e.message };
    }
});

ipcMain.handle('update-ytdlp-engine', async () => {
    try {
        const downloader = new YtDlpDownloader('dummy-url', 'dummy-path');
        const res = await downloader.checkAndUpdateEngine((prog) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('ytdlp-update-progress', { status: 'downloading', ...prog });
            }
        });
        settings.lastYtdlpUpdateCheck = Date.now();
        settingsManager.save(settings);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('ytdlp-update-progress', { status: res.updated ? 'updated' : 'latest', version: res.currentVersion, percent: 100 });
        }
        return res;
    } catch (e) {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('ytdlp-update-progress', { status: 'error', error: e.message });
        }
        return { success: false, error: e.message };
    }
});

// 12. Convert Media
ipcMain.handle('convert-media', async (event, { id, format }) => {
    const download = downloads.find(d => d.id === id);
    if (!download) {
        throw new Error('Download not found');
    }

    const inputPath = download.savePath;
    if (!fs.existsSync(inputPath)) {
        throw new Error('Source file does not exist');
    }

    const ext = path.extname(inputPath);
    const dir = path.dirname(inputPath);
    const baseName = path.basename(inputPath, ext);
    
    let targetExt = `.${format}`;
    let outputPath = path.join(dir, `${baseName}${targetExt}`);
    
    // If output path is same as input path, append _converted
    if (outputPath === inputPath) {
        outputPath = path.join(dir, `${baseName}_converted${targetExt}`);
    }

    const converter = new MediaConverter();
    activeConverters[id] = converter;

    // Run conversion asynchronously
    converter.on('progress', (progress) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('conversion-progress', { id, progress });
        }
    });

    converter.on('completed', () => {
        delete activeConverters[id];
        
        // Add converted file to downloads list as a completed file
        const newId = Date.now().toString();
        const newDownload = {
            id: newId,
            url: 'file://' + outputPath.replace(/\\/g, '/'),
            savePath: outputPath,
            filename: path.basename(outputPath),
            totalSize: fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0,
            downloaded: fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0,
            status: 'completed',
            speed: 0,
            timeRemaining: 0,
            numConnections: 1,
            quality: null,
            referer: null,
            userAgent: null,
            engine: 'direct',
            category: detectCategory(path.basename(outputPath)),
            dateAdded: new Date().toISOString()
        };
        downloads.unshift(newDownload);
        saveDownloads();
        
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('download-list-updated', downloads);
            mainWindow.webContents.send('conversion-completed', { id, newId });
        }
    });

    converter.on('error', (err) => {
        delete activeConverters[id];
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('conversion-error', { id, error: err.message });
        }
    });

    // Start conversion
    converter.convert(inputPath, outputPath, format);
    return { success: true };
});

// 13. Cancel Conversion
ipcMain.handle('cancel-conversion', (event, id) => {
    const converter = activeConverters[id];
    if (converter) {
        converter.cancel();
        delete activeConverters[id];
    }
    return { success: true };
});

// 14. Fetch Playlist Metadata
ipcMain.handle('fetch-playlist-metadata', async (event, url) => {
    const dummy = new YtDlpDownloader(url, 'dummy-path');
    await dummy.ensureBinary();
    
    return new Promise((resolve, reject) => {
        const binPath = dummy.binPath;
        const binDir = dummy.binDir;
        
        // Spawn arguments to dump flat playlist metadata
        const args = [
            url,
            '--flat-playlist',
            '--dump-single-json',
            '--no-warnings'
        ];
        const primaryStrategy = (dummy.getFallbackStrategies(url) || [])[0] || {};
        dummy.appendRuntimeAndCookieArgs(args, url, primaryStrategy);
        
        const spawnEnv = { ...process.env };
        const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
        spawnEnv[pathKey] = `${binDir}${path.delimiter}${spawnEnv[pathKey] || ''}`;
        
        console.log('[Playlist Loader] Spawning:', binPath, args.join(' '));
        
        const child = spawn(binPath, args, { env: spawnEnv });
        let stdoutData = '';
        let stderrData = '';
        
        child.stdout.on('data', (chunk) => {
            stdoutData += chunk.toString();
        });
        
        child.stderr.on('data', (chunk) => {
            stderrData += chunk.toString();
        });
        
        child.on('close', (code) => {
            if (code === 0) {
                try {
                    const parsed = JSON.parse(stdoutData);
                    
                    if (parsed && parsed.entries) {
                        const items = parsed.entries.map(entry => {
                            let videoUrl = entry.url;
                            if (videoUrl && !videoUrl.startsWith('http')) {
                                videoUrl = `https://www.youtube.com/watch?v=${videoUrl}`;
                            }
                            return {
                                id: entry.id || Date.now().toString() + Math.random().toString(),
                                url: videoUrl || url,
                                title: entry.title || 'Untitled Video',
                                duration: entry.duration || 0
                            };
                        });
                        resolve({ isPlaylist: true, title: parsed.title || 'Playlist', items });
                    } else {
                        resolve({ isPlaylist: false });
                    }
                } catch (e) {
                    console.error('[Playlist Loader] JSON parse failed:', e);
                    reject(new Error('Failed to parse playlist details.'));
                }
            } else {
                console.error('[Playlist Loader] yt-dlp failed:', code, stderrData);
                reject(new Error(stderrData || `yt-dlp exited with code ${code}`));
            }
        });
        
        child.on('error', (err) => {
            reject(err);
        });
    });
});

function normalizeDriveUrl(u) {
    try {
        const parsed = new URL(u);
        if (parsed.hostname.includes('drive.google.com')) {
            const match = parsed.pathname.match(/\/file\/d\/([^\/]+)/);
            if (match) return 'https://drive.google.com/uc?export=download&id=' + match[1];
            const id = parsed.searchParams.get('id');
            if (id && !parsed.searchParams.has('export')) return 'https://drive.google.com/uc?export=download&id=' + id;
        }
    } catch(e){}
    return u;
}

// 15. Fetch Media Size
async function fetchMediaSizeHelper(url, quality, depth = 0, options = {}) {
    if (depth > 8) return { success: false };
    
    if (url.startsWith('data:')) {
        let size = 0;
        const base64Idx = url.indexOf(';base64,');
        if (base64Idx !== -1) {
            const base64Str = url.substring(base64Idx + 8);
            size = Math.floor(base64Str.length * (3 / 4)) - (base64Str.endsWith('==') ? 2 : (base64Str.endsWith('=') ? 1 : 0));
        }
        return { success: true, size: size, title: 'download' };
    }

    if (url.startsWith('blob:')) {
        return { success: false, title: 'Blob Download (Browser Resolution Required)' };
    }

    if (isStreamUrl(url)) {
        const dummy = new YtDlpDownloader(url, 'dummy-path', { quality: quality, cookies: options.cookies, referer: options.referer });
        return new Promise((resolve) => {
            dummy.getInfo(url, quality).then(info => {
                const calculatedSize = info ? (info.filesize || info.filesize_approx || 0) : 0;
                resolve({ success: true, size: calculatedSize, title: (info && info.title) ? info.title : 'video', engine: 'ytdlp' });
            }).catch((err) => {
                console.error('[fetchMediaSizeHelper] Stream probe failed:', err);
                resolve({ success: false, size: 0 });
            });
        });
    }

    url = normalizeDriveUrl(url);

    return new Promise((resolve) => {
        try {
            const parsedUrl = new URL(url);
            const isHttps = parsedUrl.protocol === 'https:';
            const httpLib = isHttps ? require('https') : require('http');
            
            const headers = {
                'User-Agent': options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                'Accept-Encoding': 'identity'
            };
            if (options.referer || parsedUrl.hostname.includes('google.com')) {
                headers['Referer'] = options.referer || 'https://drive.google.com/';
            }
            if (options.cookies) {
                headers['Cookie'] = options.cookies;
            }

            const req = httpLib.get(url, { headers }, (res) => {
                let updatedCookies = options.cookies || '';
                const setCookies = res.headers['set-cookie'];
                if (setCookies && Array.isArray(setCookies)) {
                    const parsedCookies = setCookies.map(c => c.split(';')[0]).join('; ');
                    updatedCookies = updatedCookies ? `${updatedCookies}; ${parsedCookies}` : parsedCookies;
                }

                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                    res.destroy();
                    let redirectUrl = res.headers.location;
                    if (!redirectUrl.startsWith('http://') && !redirectUrl.startsWith('https://')) {
                        redirectUrl = new URL(redirectUrl, url).href;
                    }
                    resolve(fetchMediaSizeHelper(redirectUrl, quality, depth + 1, { ...options, cookies: updatedCookies, referer: url }));
                    return;
                }

                const contentType = res.headers['content-type'] || '';
                if (res.statusCode === 200 && contentType.includes('text/html')) {
                    let htmlData = '';
                    res.on('data', (chunk) => {
                        htmlData += chunk.toString('utf8');
                        if (htmlData.length > 50000) res.destroy();
                    });
                    res.on('end', () => {
                        const confirmMatch = htmlData.match(/href=["'](\/uc\?export=download[^"']+)["']/i) ||
                                             htmlData.match(/action=["'](https:\/\/drive\.usercontent\.google\.com\/download[^"']+)["']/i) ||
                                             htmlData.match(/href=["'](https:\/\/[^"']*confirm=[^"']+)["']/i);
                        if (confirmMatch && confirmMatch[1]) {
                            let confirmUrl = confirmMatch[1].replace(/&amp;/g, '&');
                            if (!confirmUrl.startsWith('http')) {
                                confirmUrl = new URL(confirmUrl, url).href;
                            }
                            resolve(fetchMediaSizeHelper(confirmUrl, quality, depth + 1, { ...options, cookies: updatedCookies, referer: url }));
                            return;
                        }

                        let title = 'download';
                        const titleMatch = htmlData.match(/<title>(.*?)<\/title>/i);
                        if (titleMatch && titleMatch[1]) {
                            title = titleMatch[1].trim();
                        }
                        // Fallback: generic video/media pages may still be extractable by yt-dlp
                        if (depth === 0 && !parsedUrl.pathname.toLowerCase().endsWith('.html') && !parsedUrl.hostname.includes('google.com')) {
                            const probe = new YtDlpDownloader(url, 'dummy-path', { quality: quality, cookies: options.cookies, referer: options.referer });
                            probe.getInfo(url, quality).then(info => {
                                const calculatedSize = info ? (info.filesize || info.filesize_approx || 0) : 0;
                                if (calculatedSize > 0) {
                                    resolve({ success: true, size: calculatedSize, title: (info && info.title) ? info.title : title, engine: 'ytdlp' });
                                } else {
                                    resolve({ success: true, size: 0, title });
                                }
                            }).catch(() => resolve({ success: true, size: 0, title }));
                            return;
                        }
                        resolve({ success: true, size: 0, title });
                    });
                    res.on('error', () => resolve({ success: false }));
                    return;
                }

                let contentLength = res.headers['content-length'];
                let size = contentLength ? parseInt(contentLength, 10) : 0;
                
                if (!size && res.headers['content-range']) {
                    const rangeMatch = res.headers['content-range'].match(/\/(\d+)/);
                    if (rangeMatch && rangeMatch[1]) {
                        size = parseInt(rangeMatch[1], 10);
                    }
                }

                let filename = path.basename(parsedUrl.pathname);
                const disposition = res.headers['content-disposition'];
                if (disposition) {
                    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
                    if (utf8Match && utf8Match[1]) {
                        filename = decodeURIComponent(utf8Match[1]);
                    } else {
                        const standardMatch = disposition.match(/filename=["']?([^"';]+)/i);
                        if (standardMatch && standardMatch[1]) {
                            filename = standardMatch[1];
                        }
                    }
                }

                res.destroy();
                if (!filename || filename === '/' || filename === '.') {
                    filename = 'download';
                }

                // If size is still 0, attempt a quick Range: bytes=0-1 GET probe fallback
                if (!size && depth === 0) {
                    const rangeHeaders = { ...headers, 'Range': 'bytes=0-1' };
                    httpLib.get(url, { headers: rangeHeaders }, (rangeRes) => {
                        let probedSize = 0;
                        const rangeHeaderVal = rangeRes.headers['content-range'];
                        if (rangeHeaderVal) {
                            const match = rangeHeaderVal.match(/\/(\d+)/);
                            if (match && match[1]) probedSize = parseInt(match[1], 10);
                        }
                        if (!probedSize && rangeRes.headers['content-length']) {
                            probedSize = parseInt(rangeRes.headers['content-length'], 10);
                        }
                        rangeRes.destroy();
                        resolve({ success: true, size: probedSize || 0, title: filename });
                    }).on('error', () => resolve({ success: true, size: 0, title: filename }));
                    return;
                }
                
                resolve({ success: true, size: size || 0, title: filename });
            });

            req.on('error', () => resolve({ success: false }));
            req.setTimeout(8000, () => { req.destroy(); resolve({ success: false }); });
        } catch (e) {
            resolve({ success: false });
        }
    });
}

ipcMain.handle('fetch-media-size', async (event, payload) => {
    const { url, quality, cookies, referer, userAgent } = payload || {};
    return await fetchMediaSizeHelper(url, quality, 0, { cookies, referer, userAgent });
});

ipcMain.handle('extract-universal-info', async (event, url) => {
    try {
        return await UniversalExtractor.extractInfo(url);
    } catch (e) {
        return { success: false, error: e.message };
    }
});


function isStreamUrl(urlText) {
    try {
        const parsed = new URL(urlText);
        const hostname = parsed.hostname.toLowerCase();
        return (
            hostname.includes('youtube.com') ||
            hostname.includes('youtu.be') ||
            hostname.includes('facebook.com') ||
            hostname.includes('fb.watch') ||
            hostname.includes('fb.com') ||
            hostname.includes('instagram.com') ||
            hostname.includes('instagr.am') ||
            hostname.includes('tiktok.com') ||
            hostname.includes('twitter.com') ||
            hostname.includes('x.com') ||
            hostname.includes('pinterest.com') ||
            hostname.includes('pin.it') ||
            hostname.includes('reddit.com') ||
            hostname.includes('v.redd.it') ||
            hostname.includes('vimeo.com') ||
            hostname.includes('dailymotion.com') ||
            hostname.includes('dai.ly') ||
            hostname.includes('twitch.tv') ||
            hostname.includes('soundcloud.com') ||
            hostname.includes('streamable.com') ||
            hostname.includes('vk.com') ||
            hostname.includes('bilibili.com')
        );
    } catch (e) {
        return false;
    }
}

// Core logic to coordinate download starting and updating database
async function startDownload(download, isResume = false) {
    if (activeEngines[download.id]) return;

    // Verify license status live at start
    const license = await verifyLicenseStatus();
    if (license && !license.success) {
        // License/Trial expired -> fail download and lock client
        download.status = 'failed';
        download.statusDetail = license.message || 'Trial/License Expired';
        saveDownloads();
        
        broadcast('download-status', { id: download.id, status: 'failed', error: download.statusDetail });
        broadcast('download-list-updated', downloads);
        broadcast('license-status-locked', { message: license.message, status: license.status, can_downgrade_free: !!license.can_downgrade_free });
        return;
    }

    if (license) {
        licenseStatus = {
            status: license.status,
            limits: license.limits
        };
    }

    if (download.url.startsWith('data:')) {
        // Handle data URL immediately
        broadcast('download-status', { id: download.id, status: 'connecting' });
        
        try {
            let buffer;
            const base64Idx = download.url.indexOf(';base64,');
            if (base64Idx !== -1) {
                const base64Data = download.url.substring(base64Idx + 8);
                buffer = Buffer.from(base64Data, 'base64');
            } else {
                const commaIdx = download.url.indexOf(',');
                if (commaIdx !== -1) {
                    buffer = Buffer.from(decodeURIComponent(download.url.substring(commaIdx + 1)), 'utf8');
                } else {
                    throw new Error('Invalid data URL');
                }
            }

            fs.writeFileSync(download.savePath, buffer);
            
            // Mark completed immediately
            download.status = 'completed';
            download.totalSize = buffer.length;
            download.downloaded = buffer.length;
            download.speed = 0;
            download.timeRemaining = 0;
            saveDownloads();

            broadcast('download-progress', {
                id: download.id,
                downloaded: buffer.length,
                total: buffer.length,
                percentage: 100,
                speed: 0,
                timeRemaining: 0
            });
            broadcast('download-status', { id: download.id, status: 'completed' });
            broadcast('download-list-updated', downloads);
            handleDownloadCompletion(download);
        } catch (e) {
            console.error('Data URL download failed:', e);
            download.status = 'failed';
            saveDownloads();
            broadcast('download-status', { id: download.id, status: 'failed', error: e.message });
            broadcast('download-list-updated', downloads);
        }
        return;
    }

    // Apply connections limit checks based on Free vs Pro status
    let connections = download.numConnections || 8;
    if (licenseStatus && (licenseStatus.status === 'free' || licenseStatus.status === 'trial') && licenseStatus.limits) {
        connections = Math.min(connections, licenseStatus.limits.maxSegments);
    }

    let engine;
    if (download.engine === 'ytdlp' || (download.engine !== 'native' && isStreamUrl(download.url))) {
        let rateLimit = null;
        if (settings.speedLimitEnabled && settings.maxSpeedLimit > 0) {
            const activeCount = Object.keys(activeEngines).length + 1;
            rateLimit = Math.max(1, Math.floor(settings.maxSpeedLimit / activeCount));
        }
        engine = new YtDlpDownloader(download.url, download.savePath, {
            numConnections: connections,
            quality: download.quality,
            referer: download.referer,
            rateLimit: rateLimit,
            totalSize: download.totalSize,
            downloaded: download.downloaded,
            downloadSubtitles: download.downloadSubtitles,
            cookies: download.cookies
        });
    } else {
        engine = new DownloadEngine(download.url, download.savePath, {
            numConnections: connections,
            referer: download.referer,
            userAgent: download.userAgent,
            cookies: download.cookies
        });
    }

    activeEngines[download.id] = engine;
    updateActiveDownloadLimits();

    engine.on('status', (status) => {
        if (status === 'failed' && download.engine === 'ytdlp' && !isStreamUrl(download.url) && !download._hasRetriedEngine) {
            console.warn(`[startDownload] Stream engine failed for ${download.url}. Failing over to native HTTP DownloadEngine...`);
            download._hasRetriedEngine = true;
            download.engine = 'native';
            if (activeEngines[download.id]) {
                delete activeEngines[download.id];
            }
            startDownload(download, false);
            return;
        }

        download.status = status;
        saveDownloads();
        
        // Notify windows
        broadcast('download-status', { id: download.id, status });
        broadcast('download-list-updated', downloads);

        if (status === 'paused' || status === 'failed') {
            if (activeEngines[download.id]) {
                delete activeEngines[download.id];
                updateActiveDownloadLimits();
                processQueue();
            }
        }
    });

    engine.on('filePathChanged', (newPath) => {
        download.savePath = newPath;
        download.filename = path.basename(newPath);
        download.category = detectCategory(download.filename);
        saveDownloads();
        
        broadcast('download-file-path-changed', {
            id: download.id,
            savePath: download.savePath,
            filename: download.filename,
            category: download.category
        });
        broadcast('download-list-updated', downloads);
    });

    engine.on('progress', (data) => {
        download.totalSize = data.total;
        download.downloaded = data.downloaded;
        download.speed = data.speed;
        download.timeRemaining = data.timeRemaining;
        download.statusDetail = data.statusDetail || '';
        
        saveDownloads();

        // Notify windows
        broadcast('download-progress', {
            id: download.id,
            downloaded: data.downloaded,
            total: data.total,
            percentage: data.percentage,
            speed: data.speed,
            timeRemaining: data.timeRemaining,
            statusDetail: download.statusDetail
        });
        
        if (mainWindow) {
            mainWindow.webContents.send('download-list-updated', downloads);
        }
    });

    engine.on('segmentProgress', (data) => {
        broadcast('segment-progress', {
            downloadId: download.id,
            segmentId: data.id,
            downloaded: data.downloaded,
            total: data.total,
            percentage: data.percentage
        });
    });

    engine.on('completed', () => {
        download.status = 'completed';
        download.speed = 0;
        download.timeRemaining = 0;
        saveDownloads();
        
        broadcast('download-status', { id: download.id, status: 'completed' });
        broadcast('download-list-updated', downloads);
        
        delete activeEngines[download.id];
        updateActiveDownloadLimits();
        processQueue();
        handleDownloadCompletion(download);
    });

    engine.on('error', (err) => {
        console.error(`Download error on ${download.id}:`, err);
        download.status = 'failed';
        download.statusDetail = err && err.message ? err.message : 'Download failed';
        download.speed = 0;
        download.timeRemaining = -1;
        saveDownloads();

        broadcast('download-status', { id: download.id, status: 'failed', error: err.message });
        broadcast('download-list-updated', downloads);
        
        delete activeEngines[download.id];
        updateActiveDownloadLimits();
        processQueue();
        showNotification('Download Failed', `Failed to download ${download.filename}: ${err.message}`);
    });

    engine.start(isResume);
}

// Send event to all open renderer windows
function broadcast(channel, data) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, data);
    }
    Object.values(progressWindows).forEach(win => {
        if (win && !win.isDestroyed()) {
            win.webContents.send(channel, data);
        }
    });
}

// Demo simulation removed.
