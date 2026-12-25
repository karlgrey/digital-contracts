const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, c => ENTITIES[c]);

// Unterschriften kommen vom Client: als Bild eingebettet laufen keine Skripte und
// das SVG kann kein Markup in die Seite bringen
const signatureImg = (svg) =>
  `<img src="data:image/svg+xml;base64,${Buffer.from(String(svg)).toString('base64')}" alt="Unterschrift">`;

module.exports = { escapeHtml, signatureImg };
