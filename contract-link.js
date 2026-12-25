const crypto = require('crypto');

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const baseUrl = () => process.env.BASE_URL || 'https://str.remoterepublic.com';

// 32 Byte Zufall als Hex, gleiche Form wie cancellation_token
const generateContractToken = () => crypto.randomBytes(32).toString('hex');

// Liefert die Buchungsnummer zum Token oder null (falsches Format zählt als unbekannt)
const getBookingIdByContractToken = (db, token) => {
  if (!TOKEN_PATTERN.test(String(token))) return null;
  const row = db.prepare('SELECT id FROM bookings WHERE contract_token = ?').get(token);
  return row ? row.id : null;
};

const contractPdfUrl = (token) => `${baseUrl()}/api/contract/t/${token}`;

// Der Token ist der Schlüssel zum Vertrag und darf nicht in Logs landen
const maskContractToken = (urlPath) => urlPath.replace(/(\/api\/contract(?:-preview)?\/t\/)[^/]+/i, '$1***');

module.exports = {
  generateContractToken,
  getBookingIdByContractToken,
  contractPdfUrl,
  maskContractToken
};
