import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const distDir = path.join(root, 'dist');
const gasDir = path.join(root, 'gas');

const indexPath = path.join(distDir, 'index.html');
if (!fs.existsSync(indexPath)) {
  console.error('dist/index.html not found. Run "npm run build" first.');
  process.exit(1);
}

let html = fs.readFileSync(indexPath, 'utf8');

// Inline favicon.svg as data URL if present
const faviconPath = path.join(root, 'public', 'favicon.svg');
if (fs.existsSync(faviconPath)) {
  const svgB64 = fs.readFileSync(faviconPath).toString('base64');
  const dataUri = `data:image/svg+xml;base64,${svgB64}`;
  html = html.replace(/href="\/favicon\.svg"/g, () => `href="${dataUri}"`);
}

// Remove modulepreload hints that cannot resolve inside GAS HtmlService
html = html.replace(/<link\b[^>]*rel=["']modulepreload["'][^>]*>\s*/gi, '');

// Inline built CSS stylesheets (<link rel="stylesheet" ... href="/assets/...">)
html = html.replace(
  /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["'](\/assets\/[^"']+)["'][^>]*>/gi,
  (fullTag, hrefPath) => {
    const cssFile = path.join(distDir, hrefPath.replace(/^\/+/, ''));
    if (!fs.existsSync(cssFile)) return fullTag;
    const cssText = fs.readFileSync(cssFile, 'utf8').replace(/<\/style/gi, '<\\/style');
    return `<style>\n${cssText}\n</style>`;
  }
);

// Extract and inline built scripts before </body> so #root & styles are always parsed first
const inlineScripts = [];
html = html.replace(
  /<script\b[^>]*src=["'](\/assets\/[^"']+)["'][^>]*>\s*<\/script>/gi,
  (fullTag, srcPath) => {
    const jsFile = path.join(distDir, srcPath.replace(/^\/+/, ''));
    if (!fs.existsSync(jsFile)) return fullTag;
    const jsText = fs.readFileSync(jsFile, 'utf8').replace(/<\/script/gi, '<\\/script');
    const needsModule =
      /\bimport\.meta\b/.test(jsText) ||
      /^import\b|\bimport\s*[\{"']/m.test(jsText) ||
      /^export\b|\bexport\s*\{/m.test(jsText);
    inlineScripts.push(
      needsModule
        ? `<script type="module">\n${jsText}\n</script>`
        : `<script>\n${jsText}\n</script>`
    );
    return '';
  }
);

if (inlineScripts.length > 0) {
  html = html.replace(/<\/body>/i, () => `${inlineScripts.join('\n')}\n</body>`);
}

fs.mkdirSync(gasDir, { recursive: true });
const outPath = path.join(gasDir, 'index.html');
fs.writeFileSync(outPath, html, 'utf8');
const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log(`Generated single-file GAS HTML: ${outPath} (${kb} KB)`);
