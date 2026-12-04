// Update checker against Tauri native updater + GitHub Releases API fallback (cerebellum92/waterball)
import { isTauri } from './platform.js';

export const CURRENT_VERSION = 'v0.1.14';
export const REPO_OWNER = 'cerebellum92';
export const REPO_NAME = 'waterball';
export const GITHUB_REPO_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}`;

function normalizeVersionTag(version, fallback = CURRENT_VERSION) {
  const raw = version ? String(version).trim() : String(fallback).trim();
  if (!raw) return CURRENT_VERSION;
  return raw.startsWith('v') ? raw : `v${raw}`;
}

function formatPublishedDate(rawDate) {
  if (!rawDate) return '';
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) return '';
  return parsed.toLocaleDateString('zh-TW');
}

export class UpdateChecker {
  constructor({ isTauriFn, checkNativeUpdate, relaunchApp, fetchFn } = {}) {
    this.currentVersion = CURRENT_VERSION;
    this.isTauriFn = isTauriFn || isTauri;
    this.checkNativeUpdate = checkNativeUpdate || (async () => {
      const { check } = await import('@tauri-apps/plugin-updater');
      return check();
    });
    this.relaunchApp = relaunchApp || (async () => {
      const { relaunch } = await import('@tauri-apps/plugin-process');
      return relaunch();
    });
    this.fetchFn = fetchFn || ((...args) => fetch(...args));
  }

  async fetchLatestGitHubRelease() {
    const resp = await this.fetchFn(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`, {
      headers: {
        'Accept': 'application/vnd.github.v3+json',
      },
    });

    if (resp.status === 404) {
      return { notFound: true, data: null };
    }

    if (!resp.ok) {
      throw new Error(`GitHub API 回應錯誤 (${resp.status})`);
    }

    return { notFound: false, data: await resp.json() };
  }

  async installNativeUpdate(nativeUpdate, onProgress) {
    let downloaded = 0;
    let total = 0;
    await nativeUpdate.downloadAndInstall((event) => {
      if (!event) return;
      if (event.event === 'Started') {
        total = Number(event.data?.contentLength) || 0;
        downloaded = 0;
        onProgress?.({ stage: 'downloading', downloaded, total, percent: 0 });
      } else if (event.event === 'Progress') {
        downloaded += Number(event.data?.chunkLength) || 0;
        const percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
        onProgress?.({ stage: 'downloading', downloaded, total, percent });
      } else if (event.event === 'Finished') {
        onProgress?.({ stage: 'installing', downloaded, total, percent: 100 });
      }
    });
    onProgress?.({ stage: 'relaunching', downloaded, total, percent: 100 });
    await this.relaunchApp();
  }

  /**
   * Check latest release via Tauri native updater (when available) or GitHub Releases API
   * @returns {Promise<{ hasUpdate: boolean, canAutoInstall: boolean, latestVersion: string, currentVersion: string, releaseUrl: string, releaseNotes: string, publishedAt: string, install?: Function }>}
   */
  async checkUpdate() {
    try {
      if (this.isTauriFn()) {
        try {
          const nativeUpdate = await this.checkNativeUpdate();
          if (nativeUpdate && nativeUpdate.available !== false && nativeUpdate.version) {
            const latestVersion = normalizeVersionTag(nativeUpdate.version);
            const currentVersion = normalizeVersionTag(nativeUpdate.currentVersion, this.currentVersion);
            let releaseUrl = `${GITHUB_REPO_URL}/releases/tag/${latestVersion}`;
            let releaseNotes = typeof nativeUpdate.body === 'string' ? nativeUpdate.body.trim() : '';
            let publishedAt = formatPublishedDate(nativeUpdate.date);

            if (!releaseNotes || !publishedAt) {
              try {
                const { data } = await this.fetchLatestGitHubRelease();
                if (data) {
                  const apiTag = normalizeVersionTag(data.tag_name || data.name || '');
                  if (apiTag === latestVersion) {
                    if (!releaseNotes && data.body) releaseNotes = data.body;
                    if (!publishedAt && data.published_at) publishedAt = formatPublishedDate(data.published_at);
                    if (data.html_url) releaseUrl = data.html_url;
                  }
                }
              } catch {
                // Best-effort enrichment only; native update check already succeeded.
              }
            }

            return {
              hasUpdate: true,
              canAutoInstall: true,
              latestVersion,
              currentVersion,
              releaseUrl,
              releaseNotes: releaseNotes || '包含多項效能提升與問題修復。',
              publishedAt,
              install: async (onProgress) => this.installNativeUpdate(nativeUpdate, onProgress),
            };
          }
        } catch (err) {
          console.warn('[Updater] Native check failed, falling back to GitHub API:', err);
        }
      }

      const { notFound, data } = await this.fetchLatestGitHubRelease();
      if (notFound || !data) {
        return {
          hasUpdate: false,
          canAutoInstall: false,
          latestVersion: this.currentVersion,
          currentVersion: this.currentVersion,
          releaseUrl: `${GITHUB_REPO_URL}/releases`,
          releaseNotes: '目前為最新預覽版本。',
          publishedAt: '',
        };
      }

      const latestTag = data.tag_name || data.name || '';
      const latestVerClean = latestTag.replace(/^v/, '');
      const currentVerClean = this.currentVersion.replace(/^v/, '');

      const hasUpdate = this.compareSemVer(latestVerClean, currentVerClean) > 0;

      return {
        hasUpdate,
        canAutoInstall: false,
        latestVersion: latestTag.startsWith('v') ? latestTag : `v${latestTag}`,
        currentVersion: this.currentVersion,
        releaseUrl: data.html_url || `${GITHUB_REPO_URL}/releases/latest`,
        releaseNotes: data.body || '包含多項效能提升與問題修復。',
        publishedAt: formatPublishedDate(data.published_at),
      };
    } catch (err) {
      console.warn('[Updater] Check failed:', err);
      throw err;
    }
  }

  /**
   * Compare two semver strings: a > b -> 1, a < b -> -1, a == b -> 0
   */
  compareSemVer(a, b) {
    const pa = a.split('.').map(n => parseInt(n, 10) || 0);
    const pb = b.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const na = pa[i] || 0;
      const nb = pb[i] || 0;
      if (na > nb) return 1;
      if (na < nb) return -1;
    }
    return 0;
  }
}
