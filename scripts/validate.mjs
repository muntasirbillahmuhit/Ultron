import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const serverPath = path.join(rootDir, 'server.js');
const htmlPath = path.join(rootDir, 'ULTRON.html');

execFileSync(process.execPath, ['--check', serverPath], { stdio: 'inherit' });

const serverSrc = fs.readFileSync(serverPath, 'utf8');
if (/express\.static\s*\(\s*__dirname\b/.test(serverSrc)) {
  throw new Error('Security check failed: express.static(__dirname) is disallowed.');
}

const html = fs.readFileSync(htmlPath, 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
if (!scripts.length) {
  throw new Error('No <script> block found in ULTRON.html.');
}

for (let i = 0; i < scripts.length; i++) {
  const tmpFile = path.join(os.tmpdir(), `ultron-validate-${process.pid}-${i}.js`);
  try {
    fs.writeFileSync(tmpFile, scripts[i], 'utf8');
    execFileSync(process.execPath, ['--check', tmpFile], { stdio: 'inherit' });
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore cleanup error
    }
  }
}

console.log('Validated server.js and ULTRON.html inline script(s).');
