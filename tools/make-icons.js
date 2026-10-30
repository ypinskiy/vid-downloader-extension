#!/usr/bin/env node
/* Generates icons/icon-{on,off}-{16,32,48,128}.png — no dependencies.
   Run: node tools/make-icons.js */
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------- minimal PNG encoder (8-bit RGBA) ---------- */

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(buf) {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	const typeBuf = Buffer.from(type, 'ascii');
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
	return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(size, rgba) {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(size, 0);
	ihdr.writeUInt32BE(size, 4);
	ihdr[8] = 8;  // bit depth
	ihdr[9] = 6;  // color type: RGBA
	const stride = size * 4;
	const raw = Buffer.alloc((stride + 1) * size);
	for (let y = 0; y < size; y++) {
		raw[y * (stride + 1)] = 0; // filter: none
		rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
	}
	return Buffer.concat([
		sig,
		pngChunk('IHDR', ihdr),
		pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

/* ---------- drawing ---------- */

const hexToRgb = (hex) => {
	const h = hex.replace('#', '');
	return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
	if (x < x0 || x > x1 || y < y0 || y > y1) return false;
	const dx = Math.max(x0 + r - x, x - (x1 - r), 0);
	const dy = Math.max(y0 + r - y, y - (y1 - r), 0);
	return dx * dx + dy * dy <= r * r;
}

function inTriangle(px, py, ax, ay, bx, by, cx, cy) {
	const s1 = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
	const s2 = (cx - bx) * (py - by) - (cy - by) * (px - bx);
	const s3 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx);
	return !(((s1 < 0 || s2 < 0 || s3 < 0) && (s1 > 0 || s2 > 0 || s3 > 0)));
}

function renderIcon(size, background, foreground) {
	const px = Buffer.alloc(size * size * 4);
	const [br, bg, bb] = hexToRgb(background);
	const [fr, fg, fb] = hexToRgb(foreground);

	const m = size * 0.09;
	const r = size * 0.24;
	const ax = size * 0.38, ay0 = size * 0.30, ay1 = size * 0.70; // triangle
	const bx = size * 0.74, by = size * 0.5;

	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const cx = x + 0.5, cy = y + 0.5;
			let c = [0, 0, 0, 0];
			if (inRoundedRect(cx, cy, m, m, size - m, size - m, r)) c = [br, bg, bb, 255];
			if (inTriangle(cx, cy, ax, ay0, ax, ay1, bx, by)) c = [fr, fg, fb, 255];
			const o = (y * size + x) * 4;
			px[o] = c[0]; px[o + 1] = c[1]; px[o + 2] = c[2]; px[o + 3] = c[3];
		}
	}
	return px;
}

/* 2x supersampling for smoother edges */
function renderIconSmooth(size, background, foreground) {
	const ss = 2;
	const big = renderIcon(size * ss, background, foreground);
	const out = Buffer.alloc(size * size * 4);
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let count = 0, r = 0, g = 0, b = 0;
			for (let dy = 0; dy < ss; dy++) {
				for (let dx = 0; dx < ss; dx++) {
					const o = ((y * ss + dy) * size * ss + (x * ss + dx)) * 4;
					if (big[o + 3] > 0) { count++; r += big[o]; g += big[o + 1]; b += big[o + 2]; }
				}
			}
			if (!count) continue;
			const o = (y * size + x) * 4;
			out[o] = Math.round(r / count);
			out[o + 1] = Math.round(g / count);
			out[o + 2] = Math.round(b / count);
			out[o + 3] = Math.round((255 * count) / (ss * ss));
		}
	}
	return out;
}

/* ---------- main ---------- */

const SIZES = [16, 32, 48, 128];
const OFF = { background: '#8b939e', foreground: '#f5f7fa' }; // no videos
const ON = { background: '#22c55e', foreground: '#0b3d22' }; // videos detected

const outDir = path.join(__dirname, '..', 'icons');
fs.mkdirSync(outDir, { recursive: true });

for (const s of SIZES) {
	for (const [name, colors] of [['off', OFF], ['on', ON]]) {
		const file = path.join(outDir, `icon-${name}-${s}.png`);
		fs.writeFileSync(file, encodePNG(s, renderIconSmooth(s, colors.background, colors.foreground)));
		console.log('wrote', path.relative(process.cwd(), file));
	}
}
