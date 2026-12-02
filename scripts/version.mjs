import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const MANIFESTS = [
  'package.json',
  'backend/package.json',
  'backend/package-lock.json',
  'frontend/package.json',
  'frontend/package-lock.json',
];

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function parseSemver(raw) {
  const m = String(raw || '').trim().replace(/^v/i, '').match(SEMVER_RE);
  if (!m) {
    throw new Error(`Format versi tidak valid "${raw}". Gunakan SemVer X.Y.Z (misal 1.7.0).`);
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    str: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`,
  };
}

function readJson(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
}

function writeJson(relPath, obj) {
  const fullPath = path.join(ROOT_DIR, relPath);
  fs.writeFileSync(fullPath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function getManifestVersions() {
  return MANIFESTS.map((relPath) => {
    const data = readJson(relPath);
    const rootVer = String(data.version || '').trim();
    const lockVer =
      relPath.endsWith('package-lock.json') && data.packages && data.packages['']
        ? String(data.packages[''].version || '').trim()
        : rootVer;
    return { relPath, rootVer, lockVer };
  });
}

function cmdCheck(expectedTag) {
  const entries = getManifestVersions();
  const base = entries[0].rootVer;
  parseSemver(base);

  const mismatches = [];
  for (const e of entries) {
    if (e.rootVer !== base) {
      mismatches.push(`${e.relPath} (version=${e.rootVer} !== ${base})`);
    }
    if (e.lockVer !== base) {
      mismatches.push(`${e.relPath} (packages[""].version=${e.lockVer} !== ${base})`);
    }
  }

  if (expectedTag) {
    const cleanTag = parseSemver(expectedTag).str;
    if (cleanTag !== base) {
      mismatches.push(`git tag v${cleanTag} !== package version ${base}`);
    }
  }

  if (mismatches.length > 0) {
    console.error('Ketidakcocokan versi terdeteksi:\n- ' + mismatches.join('\n- '));
    process.exit(1);
  }

  console.log(`Semua ${entries.length} manifest sinkron pada versi v${base}.`);
}

function cmdApply(targetVersion) {
  const next = parseSemver(targetVersion).str;
  for (const relPath of MANIFESTS) {
    const data = readJson(relPath);
    data.version = next;
    if (relPath.endsWith('package-lock.json') && data.packages && data.packages['']) {
      data.packages[''].version = next;
    }
    writeJson(relPath, data);
  }
  console.log(`Seluruh manifest diperbarui ke v${next}.`);
}

const [action = 'check', arg] = process.argv.slice(2);

if (action === 'check') {
  cmdCheck(arg);
} else if (action === 'set') {
  if (!arg) {
    console.error('Pemakaian: node scripts/version.mjs set <X.Y.Z>');
    process.exit(1);
  }
  cmdApply(arg);
} else if (action === 'patch' || action === 'minor' || action === 'major') {
  const current = parseSemver(readJson('package.json').version);
  const next =
    action === 'major'
      ? `${current.major + 1}.0.0`
      : action === 'minor'
      ? `${current.major}.${current.minor + 1}.0`
      : `${current.major}.${current.minor}.${current.patch + 1}`;
  cmdApply(next);
} else {
  console.error('Perintah tidak dikenal. Gunakan: check | set <X.Y.Z> | patch | minor | major');
  process.exit(1);
}
