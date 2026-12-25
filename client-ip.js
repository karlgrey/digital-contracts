const net = require('net');
const express = require('express');

const UNKNOWN_IP = 'unknown';

// Der Proxy liefert X-Forwarded-For als „IP:Port“ (IPv6 als „[IP]:Port“).
// Gibt nur die IP zurück; was keine IP ist, wird zu 'unknown'.
const normalizeIp = (value) => {
  const raw = String(value ?? '').trim();
  if (net.isIP(raw)) return raw;
  const match = raw.match(/^\[(.+)\](?::\d{1,5})?$/) || raw.match(/^(.+):\d{1,5}$/);
  return match && net.isIP(match[1]) ? match[1] : UNKNOWN_IP;
};

// Überschreibt req.ip für die ganze App: Audit-Log, Unterschriften und Rate-Limit
// lesen damit dieselbe bereinigte IP, auch in später ergänzten Routen.
const useCleanClientIp = (app) => {
  const { get } = Object.getOwnPropertyDescriptor(express.request, 'ip');
  Object.defineProperty(app.request, 'ip', {
    configurable: true,
    enumerable: true,
    get() { return normalizeIp(get.call(this)); }
  });
};

module.exports = { normalizeIp, useCleanClientIp };
