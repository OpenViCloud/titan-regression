import { test, expect } from '@playwright/test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  CLI_RELEASE, RELEASE_FINGERPRINT, RELEASE_KEY_URL, SITE, curl, goArch, goOs, latestTag, log, onPath, removeDir, run,
  runOk, tempDir, versionFields,
} from './site-env'
import { escapeRegExp } from './site-codes'

// Cases SITE-04, SITE-06, SITE-08, SITE-12, SITE-16 and SITE-22 of plan.md: what a customer downloads or reads on
// GitHub, measured with the agent's own tools (curl, shasum, gpg, gh, go, unzip, terraform, tofu). Every file goes to a
// temporary folder removed at the end of its case; nothing is installed outside it (go install of SITE-08 still fills
// the user's Go module and build caches).

const KEY_ID = RELEASE_FINGERPRINT.slice(-16)
const PROVIDER_REPO = 'OpenViCloud/terraform-provider-openvicloud'

async function download(target: string, file: string): Promise<void> {
  await runOk('curl', ['-fsSL', '-o', file, target], { timeoutMs: 300_000 })
}

// A GNUPGHOME of the case's own, so the agent's keyring is neither read nor changed.
async function importReleaseKey(dir: string): Promise<NodeJS.ProcessEnv> {
  const home = path.join(dir, 'gnupg')
  fs.mkdirSync(home, { mode: 0o700 })
  const key = path.join(dir, 'openvicloud-release.asc')
  await download(RELEASE_KEY_URL, key)
  const env = { ...process.env, GNUPGHOME: home }
  await runOk('gpg', ['--batch', '--import', key], { env })
  return env
}

// The agent gpg started for the temporary GNUPGHOME would outlive the folder.
async function stopGpgAgent(env: NodeJS.ProcessEnv | undefined): Promise<void> {
  if (env !== undefined) {
    await run('gpgconf', ['--kill', 'gpg-agent'], { env })
  }
}

async function downloadCli(dir: string): Promise<string> {
  const file = `openvicloud-${goOs()}-${goArch()}`
  await download(`${CLI_RELEASE}/${file}`, path.join(dir, file))
  fs.chmodSync(path.join(dir, file), 0o755)
  return file
}

function semverAtLeast(version: string, floor: string): boolean {
  const a = version.split('.').map(Number)
  const b = floor.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) {
      return (a[i] ?? 0) > (b[i] ?? 0)
    }
  }
  return true
}

// The item blocks of a GitHub issue form's `body:` list: `  - type: <type>` up to the next one.
function formItems(yaml: string): { type: string, text: string }[] {
  const parts = yaml.split(/^ {2}- type:\s*/m).slice(1)
  return parts.map((part) => ({ type: part.split('\n')[0].trim(), text: part }))
}

async function ghContent(repoPath: string): Promise<string> {
  const ran = await runOk('gh', ['api', `repos/OpenViCloud/titan-support/contents/${repoPath}?ref=main`, '--jq', '.content'])
  return Buffer.from(ran.stdout.replace(/\\n|\s/g, ''), 'base64').toString('utf8')
}

// Source: titan-ops features/cli/design.md#cli-download · OpenViCloud/titan-cli:.goreleaser.yaml (`builds`, binary
// `openvicloud-{{ .Os }}-{{ .Arch }}`, `checksum` SHA256SUMS, `signs`).
test('SITE-04 the CLI of the latest release checks against SHA256SUMS, its signature and its tag', async () => {
  test.setTimeout(600_000)
  const dir = tempDir('site-04')
  let gpgEnv: NodeJS.ProcessEnv | undefined
  try {
    const file = await downloadCli(dir)
    await download(`${CLI_RELEASE}/SHA256SUMS`, path.join(dir, 'SHA256SUMS'))
    await download(`${CLI_RELEASE}/SHA256SUMS.sig`, path.join(dir, 'SHA256SUMS.sig'))

    const sums = await run('shasum', ['-a', '256', '-c', 'SHA256SUMS', '--ignore-missing'], { cwd: dir })
    log(`SITE-04 shasum exit=${sums.code}: ${sums.stdout.trim()}`)
    expect(sums.code).toBe(0)
    expect(sums.stdout.split('\n')).toContain(`${file}: OK`)

    gpgEnv = await importReleaseKey(dir)
    const verify = await run('gpg', ['--verify', 'SHA256SUMS.sig', 'SHA256SUMS'], { cwd: dir, env: gpgEnv })
    log(`SITE-04 gpg --verify exit=${verify.code}: ${verify.stderr.trim()}`)
    expect(verify.code).toBe(0)
    expect(verify.stderr).toContain('Good signature from "OpenViCloud Release <sysadmin@openvicloud.com>"')
    expect(verify.stderr.replace(/\s/g, ''), 'the signing key').toContain(RELEASE_FINGERPRINT)

    const version = await runOk(path.join(dir, file), ['version'])
    const tag = await latestTag('OpenViCloud/titan-cli')
    log(`SITE-04 latest tag ${tag}; version: ${JSON.stringify(versionFields(version.stdout))}`)
    expect(versionFields(version.stdout).Version).toBe(tag.slice(1))
  } finally {
    await stopGpgAgent(gpgEnv)
    removeDir(dir)
  }
})

// Source: titan-ops features/cli/design.md#install-script · OpenViCloud/titan-landing:site/public/install.sh (`main`:
// "Downloading $file from $release", /usr/local/bin when writable or ~/.local/bin, "Installed $bin/openvicloud") ·
// OpenViCloud/titan-landing:site/nginx.conf (`location = /install.sh`).
test('SITE-06 the install script installs the latest CLI into a temporary HOME', async () => {
  test.setTimeout(600_000)
  let writable = true
  try {
    fs.accessSync('/usr/local/bin', fs.constants.W_OK)
  } catch {
    writable = false
  }
  test.skip(writable, 'N/A — /usr/local/bin is writable: the run would overwrite the real /usr/local/bin/openvicloud')

  const home = tempDir('site-06-home')
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home }
    delete env.OPENVICLOUD_SYSTEM_BIN
    // The site's address is the script's $1, never part of the command text.
    const ran = await run('sh', ['-c', 'curl -fsSL "$1/install.sh" | sh', 'sh', SITE], { env, timeoutMs: 300_000 })
    log(`SITE-06 install exit=${ran.code}\n${ran.stdout.trim()}\n${ran.stderr.trim()}`)
    expect(ran.code).toBe(0)
    expect(ran.stdout.split('\n')).toContain(`Downloading openvicloud-${goOs()}-${goArch()} from ${CLI_RELEASE}`)
    const installed = /^Installed (\S+)$/m.exec(ran.stdout)?.[1]
    expect(installed, 'a line Installed <path>').toBeTruthy()

    const version = await runOk(installed as string, ['version'], { env })
    const tag = await latestTag('OpenViCloud/titan-cli')
    expect(versionFields(version.stdout).Version).toBe(tag.slice(1))

    if (process.platform === 'darwin') {
      const xattr = await run('xattr', ['-l', installed as string])
      log(`SITE-06 xattr -l: ${xattr.stdout.trim() || '(none)'}`)
      expect(xattr.stdout).not.toContain('com.apple.quarantine')
    }

    for (const round of [1, 2]) {
      const script = await curl(`${SITE}/install.sh`)
      log(`SITE-06 /install.sh #${round} status=${script.status} cache-control=${script.headers['cache-control']} x-robots-tag=${script.headers['x-robots-tag']}`)
      expect(script.headers['cache-control']).toBe('no-cache')
      expect(script.headers['x-robots-tag']).toBeUndefined()
      expect(script.text).toContain(`release='${CLI_RELEASE}'`)
    }
  } finally {
    removeDir(home)
  }
})

// Source: titan-ops features/cli/design.md#cli-download · OpenViCloud/titan-cli:cmd/openvicloud/main.go (`buildVersion`:
// the module version when built by go install) · OpenViCloud/titan-cli:go.mod (`module github.com/OpenViCloud/titan-cli`,
// `go 1.25.11`).
test('SITE-08 go install of the latest tag prints that version', async () => {
  test.setTimeout(900_000)
  test.skip(!onPath('go'), 'N/A — Go is not installed on this machine')
  const goVersion = (await runOk('go', ['env', 'GOVERSION'])).stdout.trim().replace(/^go/, '')
  log(`SITE-08 go ${goVersion}`)
  test.skip(!semverAtLeast(goVersion, '1.25.11'), `N/A — Go ${goVersion} is older than 1.25.11`)

  const latest = await latestTag('OpenViCloud/titan-cli')
  const gobin = tempDir('site-08-gobin')
  try {
    const env = { ...process.env, GOBIN: gobin }
    const install = await run('go', ['install', `github.com/OpenViCloud/titan-cli/cmd/openvicloud@${latest}`], { env, timeoutMs: 840_000 })
    log(`SITE-08 go install @${latest} exit=${install.code} ${install.stderr.trim()}`)
    expect(install.code).toBe(0)
    const version = await run(path.join(gobin, 'openvicloud'), ['version'])
    log(`SITE-08 version exit=${version.code}: ${version.stdout.trim()}`)
    expect(version.code).toBe(0)
    expect(versionFields(version.stdout).Version).toBe(latest.slice(1))
  } finally {
    removeDir(gobin)
  }
})

// Source: titan-ops features/cli/design.md#login-on-the-web · OpenViCloud/titan-cli:command/root.go (`defaultApi`,
// `defaultAuth`) · OpenViCloud/titan-cli:command/version.go (`API`, `Login server`). The values are the CLI's own
// defaults, the same whatever environment the site runs.
test('SITE-12 the latest CLI targets prd when no endpoint is set', async () => {
  test.setTimeout(300_000)
  const dir = tempDir('site-12')
  try {
    const file = await downloadCli(dir)
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.OPENVICLOUD_API_URL
    delete env.OPENVICLOUD_AUTH_URL
    delete env.OPENVICLOUD_PORTAL_URL
    const version = await runOk(path.join(dir, file), ['version'], { env })
    const fields = versionFields(version.stdout)
    log(`SITE-12 version: ${JSON.stringify(fields)}`)
    expect(fields.API).toBe('https://api.openvicloud.com')
    expect(fields['Login server']).toBe('https://auth.openvicloud.com/auth/realms/titan')
  } finally {
    removeDir(dir)
  }
})

// Source: titan-ops features/terraform-provider/user-stories.md#us-tf-09 · titan-ops
// features/terraform-provider/design.md#provider-release · OpenViCloud/terraform-provider-openvicloud:.goreleaser.yaml
// (`archives`, `checksum`, `signs`) · OpenViCloud/terraform-provider-openvicloud:.github/workflows/release.yml
// (`FINGERPRINT`) · OpenViCloud/terraform-provider-openvicloud:terraform-registry-manifest.json.
test('SITE-16 the latest provider release: assets, checksums, signature, both registries, terraform and tofu init', async () => {
  test.setTimeout(900_000)
  const dirs: string[] = []
  let gpgEnv: NodeJS.ProcessEnv | undefined
  try {
    const tag = await latestTag(PROVIDER_REPO)
    const v = tag.slice(1)
    const prefix = `terraform-provider-openvicloud_${v}`
    const names = (await runOk('gh', ['api', `repos/${PROVIDER_REPO}/releases/latest`, '--jq', '.assets[].name'])).stdout
      .split('\n').map((name) => name.trim()).filter((name) => name !== '')
    log(`SITE-16 ${tag} assets: ${names.join(' ')}`)
    const zips = ['linux', 'darwin', 'windows'].flatMap((os) => ['amd64', 'arm64'].map((arch) => `${prefix}_${os}_${arch}.zip`))
    expect([...names].sort()).toEqual([...zips, `${prefix}_manifest.json`, `${prefix}_SHA256SUMS`, `${prefix}_SHA256SUMS.sig`].sort())

    const dir = tempDir('site-16')
    dirs.push(dir)
    const zip = `${prefix}_${goOs()}_${goArch()}.zip`
    for (const name of [`${prefix}_SHA256SUMS`, `${prefix}_SHA256SUMS.sig`, `${prefix}_manifest.json`, zip]) {
      await download(`https://github.com/${PROVIDER_REPO}/releases/download/${tag}/${name}`, path.join(dir, name))
    }
    const sumLines = fs.readFileSync(path.join(dir, `${prefix}_SHA256SUMS`), 'utf8').split('\n').filter((line) => line.trim() !== '')
    expect(sumLines, 'SHA256SUMS lines').toHaveLength(7)
    const sums = await run('shasum', ['-a', '256', '-c', `${prefix}_SHA256SUMS`, '--ignore-missing'], { cwd: dir })
    log(`SITE-16 shasum exit=${sums.code}: ${sums.stdout.trim()}`)
    expect(sums.code).toBe(0)
    expect(sums.stdout.split('\n')).toContain(`${zip}: OK`)

    const listing = await runOk('unzip', ['-l', zip], { cwd: dir })
    const entries = listing.stdout.split('\n').slice(3).filter((line) => /^\s*\d+\s+\S+\s+\S+\s+\S/.test(line))
      .map((line) => line.trim().split(/\s+/).slice(3).join(' '))
    log(`SITE-16 unzip -l ${zip}: ${entries.join(' ')}`)
    expect(entries).toEqual([`terraform-provider-openvicloud_v${v}`])

    const manifest = JSON.parse(fs.readFileSync(path.join(dir, `${prefix}_manifest.json`), 'utf8')) as { metadata?: { protocol_versions?: string[] } }
    expect(manifest.metadata?.protocol_versions).toEqual(['6.0'])

    gpgEnv = await importReleaseKey(dir)
    const verify = await run('gpg', ['--status-fd', '1', '--verify', `${prefix}_SHA256SUMS.sig`, `${prefix}_SHA256SUMS`], { cwd: dir, env: gpgEnv })
    log(`SITE-16 gpg --verify exit=${verify.code}: ${verify.stdout.trim()}`)
    expect(verify.stdout).toMatch(/^\[GNUPG:\] GOODSIG /m)
    expect(verify.stdout).toMatch(new RegExp(`^\\[GNUPG:\\] VALIDSIG ${RELEASE_FINGERPRINT}\\b`, 'm'))

    for (const registry of ['registry.terraform.io', 'registry.opentofu.org']) {
      const answer = await curl(`https://${registry}/v1/providers/openvicloud/openvicloud/${v}/download/linux/amd64`)
      const keys = (JSON.parse(answer.text) as { signing_keys?: { gpg_public_keys?: { key_id?: string }[] } })
        .signing_keys?.gpg_public_keys?.map((key) => key.key_id) ?? []
      log(`SITE-16 ${registry} status=${answer.status} key_id=${keys.join(',')}`)
      expect(answer.status).toBe(200)
      expect(keys).toContain(KEY_ID)
    }

    for (const tool of ['terraform', 'tofu']) {
      if (!onPath(tool)) {
        log(`SITE-16 ${tool} init: N/A — ${tool} is not installed`)
        test.info().annotations.push({ type: 'N/A', description: `${tool} init: ${tool} is not installed` })
        continue
      }
      const work = tempDir(`site-16-${tool}`)
      dirs.push(work)
      fs.writeFileSync(path.join(work, 'main.tf'),
        'terraform {\n  required_providers {\n    openvicloud = {\n      source = "openvicloud/openvicloud"\n    }\n  }\n}\n')
      // An empty CLI config: a dev_overrides or a plugin mirror in the agent's own config would skip the registry.
      fs.writeFileSync(path.join(work, 'empty.tfrc'), '')
      const env: NodeJS.ProcessEnv = { ...process.env, TF_CLI_CONFIG_FILE: path.join(work, 'empty.tfrc') }
      delete env.TF_PLUGIN_CACHE_DIR
      const init = await run(tool, ['init', '-input=false', '-no-color'], { cwd: work, env, timeoutMs: 300_000 })
      log(`SITE-16 ${tool} init exit=${init.code}\n${init.stdout.trim()}\n${init.stderr.trim()}`)
      expect(init.code, `${tool} init`).toBe(0)
      const installed = init.stdout.split('\n').find((line) => line.includes(`Installed openvicloud/openvicloud v${v}`))
      expect(installed, `${tool}: a line Installed openvicloud/openvicloud v${v}`).toBeTruthy()
      expect(installed).toContain(KEY_ID)
      const lock = fs.readFileSync(path.join(work, '.terraform.lock.hcl'), 'utf8')
      expect(lock).toMatch(new RegExp(`^\\s*version\\s*=\\s*"${escapeRegExp(v)}"`, 'm'))
    }
  } finally {
    await stopGpgAgent(gpgEnv)
    for (const dir of dirs) {
      removeDir(dir)
    }
  }
})

// Source: titan-ops features/support/design.md#two-channels · titan-ops features/support/design.md#issue-form.
test('SITE-22 the public support repository: issues on, private reports on, one issue form', async () => {
  const repo = JSON.parse((await runOk('gh', ['api', 'repos/OpenViCloud/titan-support', '--jq', '{has_issues,private}'])).stdout) as { has_issues?: boolean, private?: boolean }
  log(`SITE-22 repo ${JSON.stringify(repo)}`)
  expect(repo).toEqual({ has_issues: true, private: false })

  const reporting = JSON.parse((await runOk('gh', ['api', 'repos/OpenViCloud/titan-support/private-vulnerability-reporting'])).stdout) as { enabled?: boolean }
  log(`SITE-22 private-vulnerability-reporting ${JSON.stringify(reporting)}`)
  expect(reporting.enabled).toBe(true)

  const config = await ghContent('.github/ISSUE_TEMPLATE/config.yml')
  log(`SITE-22 config.yml:\n${config}`)
  expect(config).toMatch(/^blank_issues_enabled:\s*false\s*$/m)
  const links = config.split(/^contact_links:\s*$/m)[1] ?? ''
  expect([...links.matchAll(/^\s+url:\s*(\S+)\s*$/gm)].map((match) => match[1]))
    .toEqual(['https://github.com/OpenViCloud/titan-support/security/advisories/new'])

  const files = (await runOk('gh', ['api', 'repos/OpenViCloud/titan-support/contents/.github/ISSUE_TEMPLATE?ref=main', '--jq', '.[].name'])).stdout
    .split('\n').map((name) => name.trim()).filter((name) => name !== '')
  log(`SITE-22 ISSUE_TEMPLATE: ${files.join(' ')}`)
  expect(files.filter((name) => name !== 'config.yml'), 'exactly one form').toEqual(['contact.yml'])

  const form = await ghContent('.github/ISSUE_TEMPLATE/contact.yml')
  log(`SITE-22 contact.yml:\n${form}`)
  const required = formItems(form).filter((item) => /^\s+required:\s*true\s*$/m.test(item.text))
  expect(required.map((item) => item.type), 'three required fields').toEqual(['input', 'textarea', 'checkboxes'])
  const [tenant, content, confirm] = required
  expect(tenant.text).toMatch(/label:.*Tenant ID/)
  expect(tenant.text).toMatch(/description:.*Profile/)
  expect(tenant.text).toMatch(/description:.*Hồ sơ/)
  expect(content.type).toBe('textarea')
  expect(confirm.text).toMatch(/- label:.*personal data/)
})
