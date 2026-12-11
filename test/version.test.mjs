// 版本一致性：单一来源，客户端不得再硬编码
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const repo = new URL('..', import.meta.url)
const read = (name) => readFileSync(new URL(name, repo), 'utf8')

test('package.json 版本是合法 semver', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, `版本号不合法: ${pkg.version}`)
  assert.equal(pkg.name, 'dsh-emotion-voice')
})

test('client.js 不再硬编码版本号', () => {
  const client = read('client.js')
  assert.ok(!/const VERSION = ['"]/.test(client), 'client.js 里仍有硬编码 VERSION，应从服务端读取')
  assert.ok(client.includes('/dsh-voice/version'), 'client.js 应通过 /dsh-voice/version 取版本')
})

test('README 版本号用自动徽章，不再手写', () => {
  const readme = read('README.md')
  assert.ok(!/当前版本：v\d/.test(readme), 'README 里不应再写死版本号，请使用 npm 徽章')
  assert.ok(readme.includes('img.shields.io/npm/v/dsh-emotion-voice'), 'README 应使用自动徽章')
})

test('CHANGELOG 有当前版本的条目', () => {
  const pkg = JSON.parse(read('package.json'))
  const changelog = read('CHANGELOG.md')
  assert.ok(changelog.includes(`## v${pkg.version}`), `CHANGELOG 缺少 v${pkg.version} 条目`)
})

test('package.json 的 files 包含 CHANGELOG', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.files.includes('CHANGELOG.md'), 'files 应包含 CHANGELOG.md，npm 页面才会显示更新记录')
})
