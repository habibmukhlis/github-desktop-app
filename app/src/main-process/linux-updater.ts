import { execFileSync, spawn } from 'child_process'
import { app } from 'electron'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'fs'
import * as path from 'path'

export interface ILinuxUpdaterCallbacks {
  readonly onCheckingForUpdate: () => void
  readonly onUpdateAvailable: () => void
  readonly onUpdateNotAvailable: () => void
  readonly onUpdateDownloaded: () => void
  readonly onError: (error: Error) => void
}

interface IGitHubReleaseAsset {
  readonly name?: string
  readonly browser_download_url?: string
}

interface IGitHubReleaseResponse {
  readonly tag_name?: string
  readonly assets?: ReadonlyArray<IGitHubReleaseAsset>
}

const DEFAULT_LINUX_UPDATES_REPO = 'habibmukhlis/github-desktop-app'

let isCheckingOrDownloading = false
let downloadedDebPath: string | null = null

function getUpdatesRepo(): string {
  const configured = process.env.GITHUB_DESKTOP_LINUX_UPDATES_REPO?.trim()
  return configured && configured.length > 0
    ? configured
    : DEFAULT_LINUX_UPDATES_REPO
}

function getLinuxDebianArch(): 'amd64' | 'arm64' {
  return process.arch === 'arm64' ? 'arm64' : 'amd64'
}

function getInstalledDebianVersion(): string {
  try {
    const installed = execFileSync(
      'dpkg-query',
      ['-W', '-f=${Version}', 'github-desktop'],
      { encoding: 'utf8' }
    ).trim()

    if (installed.length > 0) {
      return installed
    }
  } catch {
    // Fall back to app.getVersion() if not installed via dpkg.
  }

  return app.getVersion().replace(/-/g, '~')
}

function isDebianVersionNewer(candidate: string, current: string): boolean {
  try {
    execFileSync('dpkg', ['--compare-versions', candidate, 'gt', current], {
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

export async function checkForLinuxUpdates(
  callbacks: ILinuxUpdaterCallbacks
): Promise<void> {
  if (isCheckingOrDownloading) {
    return
  }

  isCheckingOrDownloading = true

  try {
    callbacks.onCheckingForUpdate()

    const repo = getUpdatesRepo()
    const debArch = getLinuxDebianArch()
    const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`

    const response = await fetch(apiUrl, {
      headers: {
        'User-Agent': 'GitHub-Desktop-Linux-Updater',
        Accept: 'application/vnd.github+json',
      },
    })

    if (response.status === 404) {
      callbacks.onUpdateNotAvailable()
      return
    }

    if (!response.ok) {
      throw new Error(`GitHub releases API returned HTTP ${response.status}`)
    }

    const release = (await response.json()) as IGitHubReleaseResponse
    const assetPattern = new RegExp(`^github-desktop_(.+)_${debArch}\\.deb$`)
    const matchingAsset = (release.assets ?? []).find(
      asset =>
        typeof asset.name === 'string' &&
        typeof asset.browser_download_url === 'string' &&
        assetPattern.test(asset.name)
    )

    if (
      matchingAsset === undefined ||
      matchingAsset.name === undefined ||
      matchingAsset.browser_download_url === undefined
    ) {
      callbacks.onUpdateNotAvailable()
      return
    }

    const versionMatch = assetPattern.exec(matchingAsset.name)
    const latestVersion = versionMatch?.[1]

    if (latestVersion === undefined) {
      callbacks.onUpdateNotAvailable()
      return
    }

    const currentVersion = getInstalledDebianVersion()
    if (!isDebianVersionNewer(latestVersion, currentVersion)) {
      callbacks.onUpdateNotAvailable()
      return
    }

    callbacks.onUpdateAvailable()

    const updatesDir = path.join(app.getPath('temp'), 'github-desktop-updates')
    mkdirSync(updatesDir, { recursive: true })

    const finalPath = path.join(updatesDir, matchingAsset.name)
    const partPath = `${finalPath}.part`

    const downloadRes = await fetch(matchingAsset.browser_download_url, {
      headers: {
        'User-Agent': 'GitHub-Desktop-Linux-Updater',
      },
    })

    if (!downloadRes.ok) {
      throw new Error(
        `Failed to download ${matchingAsset.name}: HTTP ${downloadRes.status}`
      )
    }

    const buffer = Buffer.from(await downloadRes.arrayBuffer())
    writeFileSync(partPath, buffer)
    renameSync(partPath, finalPath)

    downloadedDebPath = finalPath
    callbacks.onUpdateDownloaded()
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e))
    log.error('Error checking for Linux updates', err)
    callbacks.onError(err)
  } finally {
    isCheckingOrDownloading = false
  }
}

export function quitAndInstallLinuxUpdate(): void {
  if (downloadedDebPath === null || !existsSync(downloadedDebPath)) {
    log.error(
      `Cannot install Linux update: downloaded package missing (${downloadedDebPath})`
    )
    return
  }

  const installScript = [
    'sleep 1',
    'if command -v pkexec >/dev/null 2>&1; then',
    '  pkexec apt-get install -y "$1"',
    'elif command -v x-terminal-emulator >/dev/null 2>&1; then',
    '  x-terminal-emulator -e sudo apt-get install -y "$1"',
    'else',
    '  exit 1',
    'fi',
    'rm -f "$1"',
    'if [ -x /usr/bin/github-desktop ]; then',
    '  nohup /usr/bin/github-desktop >/dev/null 2>&1 &',
    'else',
    '  nohup "$2" >/dev/null 2>&1 &',
    'fi',
  ].join('\n')

  const child = spawn(
    '/bin/sh',
    ['-c', installScript, '_', downloadedDebPath, process.execPath],
    {
      detached: true,
      stdio: 'ignore',
    }
  )

  child.unref()
  app.quit()
}
