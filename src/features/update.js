/**
 * !update — fetches the latest version of the bot from a GitHub repo
 * and updates files in place. Owner only.
 *
 * Configure in .env:
 *   GITHUB_REPO=username/repository
 *   GITHUB_BRANCH=main          (optional, defaults to "main")
 *   GITHUB_TOKEN=ghp_xxx        (optional, only needed for private repos)
 *
 * Strategy (always tarball — git pull only updates changed files which
 * confused users who expected a full refresh):
 *   1. Download fresh tarball from GitHub.
 *   2. Extract to temp/update/.
 *   3. Auto-detect source root (handles repos that contain a `bot/` subdir).
 *   4. Stage then copy every top-level file/directory using Node's fs.cpSync,
 *      preserving auth_info/, .env, node_modules/, package-lock.json.
 *   5. Restart so new code takes effect.
 */

import axios from 'axios';
import {
  existsSync, mkdirSync, rmSync, writeFileSync, cpSync,
  readdirSync, statSync,
} from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOT_ROOT  = join(__dirname, '../..');

// Files / folders that must NEVER be overwritten by an update
const PRESERVE = [
  'auth_info',
  '.env',
  'node_modules',
  'temp',
  '.git',
  'package-lock.json',
  'state.json',
  'sessions.json',
  'group-moderation.json',
];
let updateInProgress = false;

/**
 * Recursively count files in a directory (excluding PRESERVE).
 */
function countFiles(dir) {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const entry of readdirSync(dir)) {
    if (PRESERVE.includes(entry)) continue;
    const p = join(dir, entry);
    const st = statSync(p);
    if (st.isDirectory()) n += countFiles(p);
    else n++;
  }
  return n;
}

/**
 * Pick the right source folder inside the extracted tarball.
 * Some users put the bot files at the repo root; others nest them
 * inside a `bot/` folder. Detect by looking for src/index.js.
 */
function detectSourceRoot(extracted) {
  if (existsSync(join(extracted, 'src', 'index.js'))) return extracted;
  if (existsSync(join(extracted, 'bot', 'src', 'index.js'))) return join(extracted, 'bot');
  // GitHub adds its own directory name; some repositories also nest the bot.
  for (const entry of readdirSync(extracted)) {
    const p = join(extracted, entry);
    if (statSync(p).isDirectory() && existsSync(join(p, 'src', 'index.js'))) return p;
  }
  throw new Error('Could not find src/index.js in the downloaded repository; nothing was copied.');
}

export async function handleUpdate(sock, msg) {
  const jid    = msg.key.remoteJid;
  const repo   = (process.env.GITHUB_REPO   || '').trim();
  const branch = (process.env.GITHUB_BRANCH || 'main').trim();
  const token  = (process.env.GITHUB_TOKEN  || '').trim();

  if (!repo) {
    await sock.sendMessage(jid, {
      text:
        '❌ *GITHUB_REPO* is not set in .env\n\n' +
        'Add this to your `.env` file:\n' +
        '```\nGITHUB_REPO=username/repository\nGITHUB_BRANCH=main\n```',
    }, { quoted: msg });
    return;
  }
  if (updateInProgress) {
    return sock.sendMessage(jid, { text: '⏳ An update or restart is already in progress. Please wait.' }, { quoted: msg });
  }
  updateInProgress = true;
  let restartScheduled = false;

  try {
  await sock.sendMessage(jid, {
    text: `⏳ *Updating ${process.env.BOT_NAME || 'bot'}*\n\n📦 Repo: *${repo}*\n🌿 Branch: \`${branch}\`\n\n_Downloading fresh copy..._`,
  }, { quoted: msg });

    const url = `https://codeload.github.com/${repo}/tar.gz/refs/heads/${branch}`;
    const tmpRoot   = join(BOT_ROOT, 'temp');
    const tarPath   = join(tmpRoot, 'update.tar.gz');
    const extractTo = join(tmpRoot, 'update');
    const stageRoot = join(tmpRoot, 'update-stage');

    if (!existsSync(tmpRoot)) mkdirSync(tmpRoot, { recursive: true });
    if (existsSync(extractTo)) rmSync(extractTo, { recursive: true, force: true });
    if (existsSync(stageRoot)) rmSync(stageRoot, { recursive: true, force: true });
    mkdirSync(extractTo, { recursive: true });

    const headers = { 'User-Agent': 'queen-md-bot' };
    if (token) headers.Authorization = `token ${token}`;

    // ── Download tarball ────────────────────────────────────────────────────
    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 120_000,
      headers,
      maxRedirects: 5,
      maxContentLength: 200 * 1024 * 1024,
    });
    writeFileSync(tarPath, Buffer.from(res.data));

    // ── Extract (strip the GitHub auto-prefix dir) ──────────────────────────
    execFileSync('tar', ['-xzf', tarPath, '-C', extractTo, '--strip-components=1'], {
      timeout: 60_000,
    });

    // ── Detect where the actual bot files live in the repo ──────────────────
    const sourceRoot = detectSourceRoot(extractTo);
    const totalFiles = countFiles(sourceRoot);

    if (totalFiles === 0) {
      throw new Error('Repo appears empty or has no recognizable bot files.');
    }

    // Stage all update files first. This catches archive/read failures before
    // touching the live bot, instead of reporting success after skipped copies.
    mkdirSync(stageRoot, { recursive: true });
    for (const entry of readdirSync(sourceRoot)) {
      if (PRESERVE.includes(entry)) continue;
      const src = join(sourceRoot, entry);
      cpSync(src, join(stageRoot, entry), {
        recursive: true,
        force: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
    }
    if (!existsSync(join(stageRoot, 'src', 'index.js'))) {
      throw new Error('Staged update is missing src/index.js; live files were not changed.');
    }

    // ── Replace every staged entry; any copy error now fails the update ──────
    let copied = 0;
    for (const entry of readdirSync(stageRoot)) {
      const src = join(stageRoot, entry);
      const dst = join(BOT_ROOT, entry);
      if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
      cpSync(src, dst, {
        recursive: true,
        force: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
      });
      copied++;
    }
    if (!existsSync(join(BOT_ROOT, 'src', 'index.js'))) {
      throw new Error('Update copy finished without src/index.js in the bot root.');
    }

    // ── Cleanup ─────────────────────────────────────────────────────────────
    try { rmSync(tarPath, { force: true }); } catch {}
    try { rmSync(extractTo, { recursive: true, force: true }); } catch {}
    try { rmSync(stageRoot, { recursive: true, force: true }); } catch {}

    // The existing entry point supervises a single worker even without PM2.
    // Merely calling exit(0) on an unsupervised bot is a STOP, not a restart.
    const parentManaged = process.env.QUEEN_BOT_WORKER === '1' &&
      process.connected && typeof process.send === 'function';
    const externallyManaged = process.env.pm_id !== undefined || Boolean(process.env.INVOCATION_ID);
    const canRestart = parentManaged || externallyManaged;
    // Losing the confirmation message must not prevent a completed update
    // from restarting. No keys, settings or session registrations are removed.
    try { await sock.sendMessage(jid, {
      text:
        `✅ *Update complete!*\n\n` +
        `📦 Repo: *${repo}*\n` +
        `🌿 Branch: \`${branch}\`\n` +
        `📁 Top-level items copied: *${copied}*\n` +
        `📝 Total files refreshed: *${totalFiles}*\n` +
        `💾 Preserved: auth, configuration, paired sessions and settings.\n\n` +
        (canRestart ? `♻️ Restarting automatically in 3s. Your saved accounts will reconnect.` :
          `⚠️ This running process uses the old launcher. Restart it once with \`node src/index.js\` to activate automatic restarts for future updates. The current bot has not been stopped.`),
    }, { quoted: msg }); } catch {
      console.warn('[Update] Files updated; confirmation delivery failed.');
    }

    if (canRestart) {
      restartScheduled = true;
      setTimeout(() => {
        if (parentManaged) {
          process.send({ type: 'queen:update-restart' }, error => {
            if (!error) return;
            updateInProgress = false;
            console.error('[Update] Restart request failed; current process was kept running.');
          });
        } else {
          process.exit(0); // PM2/systemd explicitly manages this legacy process.
        }
      }, 3000);
    }
  } catch (err) {
    // Axios errors include request headers (including the private GitHub token).
    // Log only status, never the error object or its request configuration.
    console.error(`[Update] Failed (${Number(err.response?.status) || 'file operation'}).`);
    try { rmSync(join(BOT_ROOT, 'temp', 'update.tar.gz'), { force: true }); } catch {}
    try { rmSync(join(BOT_ROOT, 'temp', 'update'), { recursive: true, force: true }); } catch {}
    try { rmSync(join(BOT_ROOT, 'temp', 'update-stage'), { recursive: true, force: true }); } catch {}
    await sock.sendMessage(jid, {
      text:
        `❌ *Update failed; no automatic restart was requested.*\n\n` +
        (err.response?.status ? `GitHub returned HTTP ${Number(err.response.status)}.\n\n` : '') +
        `Check that:\n` +
        `  • *GITHUB_REPO* is correct (\`username/repository\`)\n` +
        `  • Branch *${branch}* exists\n` +
        `  • Repo is public, OR set *GITHUB_TOKEN* in .env`,
    }, { quoted: msg });
  } finally {
    if (!restartScheduled) updateInProgress = false;
  }
}
