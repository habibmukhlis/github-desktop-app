/* eslint-disable no-sync */

import * as cp from 'child_process'
import * as path from 'path'
import * as electronInstaller from 'electron-winstaller'
import { getProductName, getCompanyName } from '../app/package-info'
import {
  getDistPath,
  getOSXZipPath,
  getLinuxDebianArch,
  getLinuxDebianPackagePath,
  getLinuxDebianVersion,
  getWindowsIdentifierName,
  getWindowsStandaloneName,
  getWindowsInstallerName,
  shouldMakeDelta,
  getUpdatesURL,
  isPublishable,
  getBundleSizes,
  getDistRoot,
  getDistArchitecture,
  getExecutableName,
  getIconDirectory,
} from './dist-info'
import { isGitHubActions } from './build-platforms'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { getVersion } from '../app/package-info'
import { computeBundleHashSync } from '../app/src/lib/compute-bundle-hash'
import { rename } from 'fs/promises'
import { join } from 'path'
import { assertNonNullable } from '../app/src/lib/fatal-error'

const distPath = getDistPath()
const productName = getProductName()
const outputDir = getDistRoot()

const assertExistsSync = (path: string) => {
  if (!existsSync(path)) {
    throw new Error(`Expected ${path} to exist`)
  }
}

if (process.platform === 'darwin') {
  packageOSX()
} else if (process.platform === 'win32') {
  packageWindows()
} else if (process.platform === 'linux') {
  packageLinux()
} else {
  console.error(`I don't know how to package for ${process.platform} :(`)
  process.exit(1)
}

console.log('Writing bundle size info…')
writeFileSync(
  path.join(getDistRoot(), 'bundle-size.json'),
  JSON.stringify(getBundleSizes())
)

console.log('Writing bundle hash…')
writeFileSync(
  path.join(getDistRoot(), 'bundle-hash.json'),
  JSON.stringify({
    bundleHash: computeBundleHashSync(path.join(__dirname, '..', 'out')),
  })
)

function packageOSX() {
  const dest = getOSXZipPath()
  rmSync(dest, { recursive: true, force: true })

  console.log('Packaging for macOS…')
  cp.execSync(
    `ditto -ck --keepParent "${distPath}/${productName}.app" "${dest}"`
  )
}

function packageWindows() {
  const iconSource = join(getIconDirectory(), 'icon-logo.ico')

  if (!existsSync(iconSource)) {
    console.error(`expected setup icon not found at location: ${iconSource}`)
    process.exit(1)
  }

  const splashScreenPath = path.resolve(
    __dirname,
    '../app/static/logos/win32-installer-splash.gif'
  )

  if (!existsSync(splashScreenPath)) {
    console.error(
      `expected setup splash screen gif not found at location: ${splashScreenPath}`
    )
    process.exit(1)
  }

  const iconUrl = 'https://desktop.githubusercontent.com/app-icon.ico'

  const nugetPkgName = getWindowsIdentifierName()
  const options: electronInstaller.Options = {
    name: nugetPkgName,
    appDirectory: distPath,
    outputDirectory: outputDir,
    authors: getCompanyName(),
    iconUrl: iconUrl,
    setupIcon: iconSource,
    loadingGif: splashScreenPath,
    exe: `${nugetPkgName}.exe`,
    title: productName,
    setupExe: getWindowsStandaloneName(),
    setupMsi: getWindowsInstallerName(),
  }

  if (shouldMakeDelta()) {
    const url = new URL(getUpdatesURL())
    // Make sure Squirrel.Windows isn't affected by partially or completely
    // disabled releases.
    url.searchParams.set('bypassStaggeredRelease', '1')
    options.remoteReleases = url.toString()
  }

  if (isGitHubActions() && isPublishable()) {
    assertNonNullable(process.env.RUNNER_TEMP, 'Missing RUNNER_TEMP env var')

    const acsPath = join(process.env.RUNNER_TEMP, 'acs')
    const dlibPath = join(acsPath, 'bin', 'x64', 'Azure.CodeSigning.Dlib.dll')

    assertExistsSync(dlibPath)

    const metadataPath = join(acsPath, 'metadata.json')
    const acsMetadata = {
      Endpoint: 'https://wus3.codesigning.azure.net/',
      CodeSigningAccountName: 'GitHubInc',
      CertificateProfileName: 'GitHubInc',
      CorrelationId: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    }
    writeFileSync(metadataPath, JSON.stringify(acsMetadata))

    options.signWithParams = `/v /fd SHA256 /tr "http://timestamp.acs.microsoft.com" /td SHA256 /dlib "${dlibPath}" /dmdf "${metadataPath}"`
  }

  console.log('Packaging for Windows…')
  electronInstaller
    .createWindowsInstaller(options)
    .then(() => console.log(`Installers created in ${outputDir}`))
    .then(async () => {
      // electron-winstaller (more specifically Squirrel.Windows) doesn't let
      // us control the name of the nuget packages but we want them to include
      // the architecture similar to how the setup exe and msi do so we'll just
      // have to rename them here after the fact.
      const arch = getDistArchitecture()
      const prefix = `${getWindowsIdentifierName()}-${getVersion()}`

      for (const kind of shouldMakeDelta() ? ['full', 'delta'] : ['full']) {
        const from = join(outputDir, `${prefix}-${kind}.nupkg`)
        const to = join(outputDir, `${prefix}-${arch}-${kind}.nupkg`)

        console.log(`Renaming ${from} to ${to}`)
        await rename(from, to)
      }
    })
    .catch(e => {
      console.error(`Error packaging: ${e}`)
      process.exit(1)
    })
}

function packageLinux() {
  assertExistsSync(distPath)

  const debPath = getLinuxDebianPackagePath()
  const debArch = getLinuxDebianArch()
  const debVersion = getLinuxDebianVersion()
  const stagingDir = join(outputDir, 'deb-staging')
  const execName = getExecutableName()

  rmSync(debPath, { force: true })
  rmSync(stagingDir, { recursive: true, force: true })

  console.log(`Packaging .deb for Linux (${debArch})…`)

  const optDir = join(stagingDir, 'opt', 'github-desktop')
  const binDir = join(stagingDir, 'usr', 'bin')
  const appsDir = join(stagingDir, 'usr', 'share', 'applications')
  const iconDir = join(
    stagingDir,
    'usr',
    'share',
    'icons',
    'hicolor',
    '512x512',
    'apps'
  )
  const debianDir = join(stagingDir, 'DEBIAN')

  mkdirSync(optDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(appsDir, { recursive: true })
  mkdirSync(iconDir, { recursive: true })
  mkdirSync(debianDir, { recursive: true })

  cpSync(distPath, optDir, { recursive: true, verbatimSymlinks: true })
  symlinkSync(`/opt/github-desktop/${execName}`, join(binDir, 'github-desktop'))

  const linuxIcon = path.resolve(
    __dirname,
    '../app/static/linux/icon-logo.png'
  )
  assertExistsSync(linuxIcon)
  cpSync(linuxIcon, join(iconDir, 'github-desktop.png'))

  const desktopEntry = [
    '[Desktop Entry]',
    `Name=${productName}`,
    'Comment=Simple collaboration from your desktop',
    'GenericName=Git Client',
    'Exec=/usr/bin/github-desktop %U',
    'Icon=github-desktop',
    'Type=Application',
    'StartupNotify=true',
    `StartupWMClass=${productName}`,
    'Categories=Development;RevisionControl;',
    'MimeType=x-scheme-handler/x-github-desktop-auth;x-scheme-handler/x-github-client;x-scheme-handler/github-mac;x-scheme-handler/github-windows;',
    '',
  ].join('\n')
  writeFileSync(join(appsDir, 'github-desktop.desktop'), desktopEntry)

  const controlFile = [
    'Package: github-desktop',
    `Version: ${debVersion}`,
    'Section: devel',
    'Priority: optional',
    `Architecture: ${debArch}`,
    `Maintainer: ${getCompanyName()} <opensource+desktop@github.com>`,
    'Depends: libsecret-1-0, libxss1, libnotify4, libnss3, libxtst6, xdg-utils, libasound2t64 | libasound2',
    'Description: Simple collaboration from your desktop',
    ' GitHub Desktop is an open-source Electron application for interacting',
    ' with GitHub and Git repositories.',
    '',
  ].join('\n')
  writeFileSync(join(debianDir, 'control'), controlFile)

  const postinst = [
    '#!/bin/sh',
    'set -e',
    'if [ -f /opt/github-desktop/chrome-sandbox ]; then',
    '  chown root:root /opt/github-desktop/chrome-sandbox',
    '  chmod 4755 /opt/github-desktop/chrome-sandbox',
    'fi',
    'if command -v update-desktop-database >/dev/null 2>&1; then',
    '  update-desktop-database -q /usr/share/applications || true',
    'fi',
    'if command -v gtk-update-icon-cache >/dev/null 2>&1; then',
    '  gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true',
    'fi',
    '',
  ].join('\n')
  const postinstPath = join(debianDir, 'postinst')
  writeFileSync(postinstPath, postinst)
  chmodSync(postinstPath, 0o755)

  cp.execFileSync('dpkg-deb', ['--build', '--root-owner-group', stagingDir, debPath], {
    stdio: 'inherit',
  })

  rmSync(stagingDir, { recursive: true, force: true })
  console.log(`Created Debian package: ${debPath}`)
}
