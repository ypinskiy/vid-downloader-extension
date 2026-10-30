/* Service worker: icon state, download orchestration, byte-stream assembly. */

const ICON_ON = {
	16: 'icons/icon-on-16.png', 32: 'icons/icon-on-32.png',
	48: 'icons/icon-on-48.png', 128: 'icons/icon-on-128.png',
};
const ICON_OFF = {
	16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png',
	48: 'icons/icon-off-48.png', 128: 'icons/icon-off-128.png',
};

/** jobId -> { parts, mime, filename, total, received } */
const jobs = new Map();
/** tabId -> Map(frameId -> videoCount) */
const frameCounts = new Map();

const isWebUrl = (url) => typeof url === 'string' && /^https?:/i.test(url);
const errMsg = (e) => (e && e.message) || String(e);

/* ---------------- tab icon / badge ---------------- */

async function applyState(tab, hasVideos, count) {
	try {
		await chrome.action.setIcon({ tabId: tab.id, path: hasVideos ? ICON_ON : ICON_OFF });
		await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#1d4ed8' });
		await chrome.action.setBadgeText({
			tabId: tab.id,
			text: hasVideos && count > 0 ? String(count) : '',
		});
	} catch { /* tab may have closed */ }
}

function recordFrameCount(tabId, frameId, count) {
	let m = frameCounts.get(tabId);
	if (!m) { m = new Map(); frameCounts.set(tabId, m); }
	m.set(frameId, count | 0);
	let total = 0;
	for (const c of m.values()) total += c;
	chrome.tabs.get(tabId).then((tab) => applyState(tab, total > 0, total)).catch(() => { });
}

chrome.runtime.onInstalled.addListener(async () => {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	if (tab) applyState(tab, false, 0);
});

chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
	if (change.status === 'loading' && isWebUrl(tab.url)) {
		frameCounts.delete(tab.id);
		applyState(tab, false, 0);
	}
});

chrome.tabs.onRemoved.addListener((tabId) => frameCounts.delete(tabId));

/* ---------------- messages ---------------- */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	if (!msg || typeof msg.type !== 'string') return;

	if (msg.type === 'videosChanged' && sender.tab) {
		recordFrameCount(sender.tab.id, sender.frameId || 0, msg.count);
		return;
	}

	if (msg.type === 'downloadDirect') {
		const wanted = String(msg.filename || '').split(/[\\/]/).pop() || '';

		// The server's Content-Disposition header can override the filename we
		// proposed. If so, force the requested name back on (best-effort).
		const enforceName = async (id) => {
			if (!wanted) return;
			try {
				const item = await chrome.downloads.fetch(id);
				const actual = String((item && item.filename) || '').split(/[\\/]/).pop() || '';
				if (actual && actual !== wanted) {
					await chrome.downloads.update(id, { filename: wanted });
					console.log(`[video-dl bg] server forced "${actual}" -> renamed to "${wanted}"`);
				}
			} catch (e) {
				console.warn('[video-dl bg] could not enforce filename:', e);
			}
		};

		chrome.downloads
			.download({ url: msg.url, filename: msg.filename, conflictAction: 'uniquify', saveAs: false })
			.then(async (id) => {
				await enforceName(id);
				sendResponse({ ok: true, id });
			})
			.catch((e) => sendResponse({ ok: false, error: errMsg(e) }));
		return true; // async response
	}


	if (msg.type === 'downloadStart') {
		jobs.set(msg.jobId, {
			parts: [],
			mime: msg.mime || 'application/octet-stream',
			filename: msg.filename || 'video',
			total: Number(msg.total) || 0,
			received: 0,
		});
		sendResponse({ ok: true });
	}
});

/* ---------------- streamed bytes (blob: / MSE / fetched) ---------------- */

chrome.runtime.onConnect.addListener((port) => {
	if (port.name !== 'videoStream' || !jobs.has(port.jobId)) {
		try { port.disconnect(); } catch { }
		return;
	}
	const job = jobs.get(port.jobId);

	port.onMessage.addListener((msg) => {
		if (!msg) return;
		if (msg.type === 'chunk') {
			if (msg.data && msg.data.byteLength) {
				job.parts.push(msg.data);
				job.received += msg.data.byteLength;
			}
		} else if (msg.type === 'done') {
			finishJob(job).then((result) => {
				try { port.postMessage(result); } catch { }
				jobs.delete(port.jobId);
			});
		} else if (msg.type === 'cancel') {
			jobs.delete(port.jobId);
			try { port.disconnect(); } catch { }
		}
	});
});

async function finishJob(job) {
	const blob = new Blob(job.parts, { type: job.mime });
	const url = URL.createObjectURL(blob);
	try {
		const id = await chrome.downloads.download({
			url,
			filename: job.filename,
			conflictAction: 'uniquify',
			saveAs: false,
		});
		const state = await waitDownloadState(id);
		if (state === 'interrupted') {
			const item = (await chrome.downloads.search({ id }).catch(() => [])).find((d) => d.id === id);
			throw new Error((item && item.error) || 'Download was interrupted (the server may have blocked it)');
		}
		return { ok: true, state };
	} catch (e) {
		return { ok: false, error: errMsg(e) };
	} finally {
		URL.revokeObjectURL(url);
	}
}

function waitDownloadState(id, timeoutMs = 5 * 60 * 1000) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (state) => {
			if (settled) return;
			settled = true;
			chrome.downloads.onChanged.removeListener(listener);
			clearTimeout(timer);
			resolve(state);
		};
		const timer = setTimeout(() => finish('timeout'), timeoutMs);
		const listener = (delta) => {
			if (delta.id === id && delta.state && delta.state.current) {
				const s = delta.state.current;
				if (s === 'complete' || s === 'canceled' || s === 'interrupted') finish(s);
			}
		};
		chrome.downloads.onChanged.addListener(listener);
	});
}
