// Create right-click context menu item on installation
chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({
        id: "download-with-saveify",
        title: "Download with Saveify",
        contexts: ["link", "video", "audio", "image"]
    });
    chrome.contextMenus.create({
        id: "download-all-with-saveify",
        title: "Download all links with Saveify",
        contexts: ["page", "link"]
    });
});

// Listen for context menu clicks
chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === "download-with-saveify") {
        const url = shouldPreferSrcUrl(info) ? info.srcUrl : info.linkUrl;
        if (url) {
            // Check domain exclusion list before initiating download
            getSettingsFromNative((settings) => {
                const excluded = settings.excludedDomains || [];
                let downloadHost = '';
                try { downloadHost = new URL(url).hostname; } catch(e) {}
                let tabHost = '';
                try { tabHost = new URL(tab ? tab.url : '').hostname; } catch(e) {}
                
                if (isDomainExcluded(downloadHost, excluded) || isDomainExcluded(tabHost, excluded)) {
                    console.log('[Saveify Helper] Context menu download skipped: domain is excluded.');
                    return;
                }
                
                if (url.startsWith('blob:')) {
                    const fallbackName = getFilenameFromUrl(url) || 'download';
                    resolveBlobUrl(url, tab ? tab.id : null, (resolvedUrl) => {
                        sendToSaveify(resolvedUrl, fallbackName, tab ? tab.url : null);
                    });
                } else {
                    const filename = getFilenameFromUrl(url);
                    sendToSaveify(url, filename, tab ? tab.url : null);
                }
            });
        }
    } else if (info.menuItemId === "download-all-with-saveify") {
        if (tab && tab.id) {
            chrome.tabs.sendMessage(tab.id, { action: "downloadAllLinks" });
        }
    }
});

function shouldPreferSrcUrl(info) {
    if (!info.srcUrl) return false;
    if (!info.linkUrl) return true;

    const linkExt = getFileExtension(info.linkUrl);
    const nonWebpageExtensions = [
        'zip', 'rar', '7z', 'tar', 'gz', 
        'mp3', 'wav', 'aac', 'flac', 'ogg', 'm4a', 'wma',
        'mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv',
        'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'epub',
        'exe', 'msi', 'apk', 'dmg', 'bat',
        'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg'
    ];
    if (nonWebpageExtensions.includes(linkExt)) {
        return false; // Prefer linkUrl (points to a downloadable archive/media/document file)
    }
    return true; // Prefer srcUrl (webpage link, so we want the image itself)
}

// Intercept browser downloads automatically
chrome.downloads.onDeterminingFilename.addListener((item) => {
    const filename = item.filename || '';
    const url = item.url || '';
    
    // Check file extension
    const ext = getFileExtension(filename || url);
    const interceptableExtensions = [
        'zip', 'rar', '7z', 'tar', 'gz', 
        'mp3', 'wav', 'aac', 'flac', 'ogg', 'm4a', 'wma',
        'mp4', 'mkv', 'webm', 'avi', 'mov', 'flv', 'wmv',
        'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'epub',
        'exe', 'msi', 'apk', 'dmg', 'bat',
        'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg',
        'html', 'htm'
    ];

    const isBlob = url.startsWith('blob:');
    if (interceptableExtensions.includes(ext) || isBlob) {
        // Fetch exclude settings and check if domain should be ignored
        getSettingsFromNative((settings) => {
            const excluded = settings.excludedDomains || [];
            let downloadHost = '';
            try {
                const cleanUrl = isBlob ? url.replace('blob:', '') : url;
                downloadHost = new URL(cleanUrl).hostname;
            } catch(e) {}
            let referrerHost = '';
            try { referrerHost = new URL(item.referrer || '').hostname; } catch(e) {}
            
            if (isDomainExcluded(downloadHost, excluded) || isDomainExcluded(referrerHost, excluded)) {
                console.log('[Saveify Helper] Interception skipped: domain is excluded.');
                return;
            }
            
            // Cancel the browser download immediately
            chrome.downloads.cancel(item.id, () => {
                if (chrome.runtime.lastError) {
                    console.log('Download cancel status:', chrome.runtime.lastError.message);
                }
                
                chrome.downloads.erase({ id: item.id }, () => {
                    if (chrome.runtime.lastError) {
                        console.log('Download erase status:', chrome.runtime.lastError.message);
                    }
                });
            });

            if (isBlob) {
                resolveBlobUrl(url, item.tabId, (resolvedUrl) => {
                    sendToSaveify(resolvedUrl, filename, item.referrer);
                });
            } else {
                sendToSaveify(url, filename, item.referrer);
            }
        });
    }
});

function resolveBlobUrl(url, tabId, callback) {
    if (tabId && tabId !== -1) {
        chrome.tabs.sendMessage(tabId, { action: "resolveBlob", url: url }, (response) => {
            if (chrome.runtime.lastError || !response || !response.dataUrl) {
                tryResolveViaActiveTab(url, callback);
            } else {
                callback(response.dataUrl);
            }
        });
    } else {
        tryResolveViaActiveTab(url, callback);
    }
}

function tryResolveViaActiveTab(url, callback) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0] && tabs[0].id) {
            chrome.tabs.sendMessage(tabs[0].id, { action: "resolveBlob", url: url }, (response) => {
                if (response && response.dataUrl) {
                    callback(response.dataUrl);
                } else {
                    let host = '';
                    try { host = new URL(url.replace('blob:', '')).hostname; } catch(e) {}
                    if (host) {
                        chrome.tabs.query({ url: `*://${host}/*` }, (domainTabs) => {
                            if (domainTabs && domainTabs[0] && domainTabs[0].id) {
                                chrome.tabs.sendMessage(domainTabs[0].id, { action: "resolveBlob", url: url }, (resp2) => {
                                    if (resp2 && resp2.dataUrl) {
                                        callback(resp2.dataUrl);
                                    } else {
                                        callback(url);
                                    }
                                });
                            } else {
                                callback(url);
                            }
                        });
                    } else {
                        callback(url);
                    }
                }
            });
        } else {
            callback(url);
        }
    });
}

function formatNetscapeCookies(cookies) {
    if (!cookies || !cookies.length) return '';
    const lines = ['# Netscape HTTP Cookie File'];
    for (const c of cookies) {
        if (!c || !c.domain || !c.name) continue;
        const domain = c.domain;
        const includeSubdomains = domain.startsWith('.') ? 'TRUE' : 'FALSE';
        const pathVal = c.path || '/';
        const secure = c.secure ? 'TRUE' : 'FALSE';
        const expiry = c.expirationDate ? Math.floor(c.expirationDate) : 0;
        const val = String(c.value || '').replace(/[\r\n\t]/g, '');
        lines.push(`${domain}\t${includeSubdomains}\t${pathVal}\t${secure}\t${expiry}\t${c.name}\t${val}`);
    }
    return lines.join('\n') + '\n';
}

function getCookieDetailsForUrl(url, callback) {
    if (!chrome.cookies || !url || url.startsWith('data:')) {
        callback({ header: '', netscape: '' });
        return;
    }
    const cleanUrl = url.startsWith('blob:') ? url.replace('blob:', '') : url;
    let domain = '';
    try { domain = new URL(cleanUrl).hostname; } catch(e) {}
    const parts = domain ? domain.split('.') : [];
    const parentDomain = parts.length > 2 ? parts.slice(-2).join('.') : domain;

    try {
        chrome.cookies.getAll({ url: cleanUrl }, (cookies) => {
            const urlCookies = (!chrome.runtime.lastError && cookies) ? cookies : [];
            if (parentDomain) {
                chrome.cookies.getAll({ domain: parentDomain }, (domainCookies) => {
                    const mergedMap = new Map();
                    for (const c of urlCookies) mergedMap.set(`${c.domain}|${c.path}|${c.name}`, c);
                    if (!chrome.runtime.lastError && domainCookies) {
                        for (const c of domainCookies) mergedMap.set(`${c.domain}|${c.path}|${c.name}`, c);
                    }
                    const all = Array.from(mergedMap.values());
                    const header = all.map(c => `${c.name}=${c.value}`).join('; ');
                    callback({ header, netscape: formatNetscapeCookies(all) });
                });
            } else {
                const header = urlCookies.map(c => `${c.name}=${c.value}`).join('; ');
                callback({ header, netscape: formatNetscapeCookies(urlCookies) });
            }
        });
    } catch(e) {
        callback({ header: '', netscape: '' });
    }
}

function getCookiesForUrl(url, callback) {
    getCookieDetailsForUrl(url, (res) => callback(res.header || ''));
}

function sendToSaveify(url, filename, referer) {
    const cookieLookupUrl = (referer && referer.startsWith('http')) ? referer : url;
    getCookieDetailsForUrl(cookieLookupUrl, ({ header, netscape }) => {
        sendNativeMessage({
            action: 'grab',
            payload: {
                url: url,
                filename: filename,
                referer: referer || null,
                userAgent: navigator.userAgent,
                cookies: header || null,
                netscapeCookies: netscape || null,
                engine: 'basic'
            }
        }, (response) => {
            if (response && response.status === 'ok') {
                console.log('[Saveify Helper] Link successfully grabbed via Native Messaging:', response);
            } else {
                console.error('[Saveify Helper] Native Messaging grab failed:', response ? response.error : 'unknown error');
            }
        });
    });
}

function getFileExtension(str) {
    if (!str) return '';
    let pathStr = str;
    if (str.startsWith('http://') || str.startsWith('https://')) {
        try {
            const url = new URL(str);
            pathStr = url.pathname;
        } catch (e) {}
    }
    const lastSegment = pathStr.substring(pathStr.lastIndexOf('/') + 1);
    const cleanSegment = lastSegment.split('?')[0].split('#')[0];
    const parts = cleanSegment.split('.');
    if (parts.length > 1) {
        return parts.pop().toLowerCase();
    }
    return '';
}

function getFilenameFromUrl(urlText) {
    if (!urlText) return null;
    if (urlText.startsWith('data:')) {
        return 'download';
    }
    try {
        const url = new URL(urlText);
        let pathname = url.pathname;
        let filename = pathname.substring(pathname.lastIndexOf('/') + 1);
        if (filename.indexOf('?') > -1) {
            filename = filename.substring(0, filename.indexOf('?'));
        }
        filename = decodeURIComponent(filename);
        return filename || null;
    } catch (e) {
        return null;
    }
}

function isDomainExcluded(hostname, excludedDomains) {
    if (!excludedDomains || !Array.isArray(excludedDomains)) return false;
    const hostLower = hostname.toLowerCase();
    return excludedDomains.some(domain => {
        const domainLower = domain.trim().toLowerCase();
        if (!domainLower) return false;
        return hostLower === domainLower || hostLower.endsWith('.' + domainLower);
    });
}

function sendNativeMessage(message, callback) {
    chrome.runtime.sendNativeMessage(
        'com.saveify.app',
        message,
        (response) => {
            if (chrome.runtime.lastError) {
                console.error('[Saveify Helper] Native Messaging error:', chrome.runtime.lastError.message);
                callback({ error: chrome.runtime.lastError.message });
            } else {
                callback(response);
            }
        }
    );
}

function getSettingsFromNative(callback) {
    sendNativeMessage({ action: 'get-settings' }, (response) => {
        if (response && !response.error) {
            callback(response);
        } else {
            // Fallback default settings if app is not running
            callback({
                excludedDomains: [],
                queueEnabled: false,
                maxConcurrentDownloads: 3,
                speedLimitEnabled: false,
                maxSpeedLimit: 0,
                schedulerEnabled: false,
                clipboardMonitorEnabled: false
            });
        }
    });
}

// Listen for messages from content scripts
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.action === 'get-settings') {
        getSettingsFromNative((settings) => {
            sendResponse(settings);
        });
        return true; // Keep channel open for async response
    }
    if (message && message.action === 'grab') {
        const grabUrl = (message.payload && message.payload.url) || '';
        if (message.payload && !message.payload.netscapeCookies && grabUrl) {
            getCookieDetailsForUrl(grabUrl, ({ header, netscape }) => {
                const enriched = {
                    ...message.payload,
                    cookies: message.payload.cookies || header || null,
                    netscapeCookies: netscape || null
                };
                sendNativeMessage({ action: 'grab', payload: enriched }, (response) => sendResponse(response));
            });
            return true;
        }
        sendNativeMessage({
            action: 'grab',
            payload: message.payload
        }, (response) => {
            sendResponse(response);
        });
        return true;
    }
    if (message && message.action === 'sendToSaveify') {
        sendToSaveify(message.url, message.filename || 'download', sender && sender.tab ? sender.tab.url : null);
        sendResponse({ success: true });
        return true;
    }
    if (message && message.action === 'get-video-info') {
        getCookieDetailsForUrl(message.url, ({ netscape }) => {
            sendNativeMessage({
                action: 'get-video-info',
                payload: { url: message.url, netscapeCookies: netscape || null }
            }, (response) => {
                sendResponse(response);
            });
        });
        return true;
    }
});

// Keep desktop app cookies fresh whenever user loads major media sites
const SYNC_COOKIE_DOMAINS = ['youtube.com', 'facebook.com', 'instagram.com', 'tiktok.com', 'x.com', 'twitter.com'];
const lastDomainSyncMap = new Map();

if (chrome.tabs && chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
        if (changeInfo.status !== 'complete' || !tab || !tab.url || !tab.url.startsWith('http')) return;
        try {
            const host = new URL(tab.url).hostname.toLowerCase();
            const matched = SYNC_COOKIE_DOMAINS.find(d => host === d || host.endsWith('.' + d));
            if (!matched) return;
            const now = Date.now();
            if (now - (lastDomainSyncMap.get(matched) || 0) < 30000) return;
            lastDomainSyncMap.set(matched, now);
            getCookieDetailsForUrl(tab.url, ({ netscape }) => {
                if (netscape) {
                    sendNativeMessage({ action: 'sync-cookies', payload: { netscapeCookies: netscape } }, () => {});
                }
            });
        } catch (_) {}
    });
}
