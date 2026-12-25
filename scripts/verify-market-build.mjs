import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] || process.cwd());
const requiredFiles = ['main.js', 'manifest.json', 'styles.css', 'package.json', 'esbuild.config.mjs', 'README.md'];
const sourceFiles = [
  'src/main.ts',
  'src/settings.ts',
  'src/sync.ts',
  'src/sync.test.ts',
  'src/config-backup.ts',
  'src/config-backup.test.ts',
  'src/companion-protocol.ts',
  'src/desktop-variables.ts',
];
const removedPaths = [
  'src/website-stubs',
  'src/client-info.ts',
  'src/client-info.test.ts',
  'src/client-update-state.ts',
  'src/client-update-state-market.ts',
  'src/updater.ts',
  'src/website-update.ts',
  'src/website-update.test.ts',
  'src/website-integration.ts',
  'src/update-gate.ts',
  'src/companion-host.ts',
  'src/companion-host.test.ts',
  'src/desktop-settings-page.ts',
  'src/plugin-dependency.ts',
  'src/plugin-dependency.test.ts',
  'src/local-recovery-dispatch.ts',
  'src/local-recovery-dispatch.test.ts',
  'src/local-retry-ui.ts',
  'src/local-retry-ui.test.ts',
  'src/local-retry-presentation.ts',
  'src/local-retry-presentation.test.ts',
  'src/favorite-import.ts',
  'src/favorite-import.test.ts',
  'src/local-ai-document.ts',
  'src/local-ai-document.test.ts',
  'src/source-properties-settings.test.ts',
  'src/material-folder.test.ts',
];
const forbidden = /from ['"]\.\/updater['"]|src\/updater\.ts|check-for-updates|checkForUpdates|triggerManualUpdateCheck|performUpdate|initAutoUpdate|startUpdateInterval|autoUpdateEnabled|updateChannel|lastUpdateCheckAt|ignoredUpdateVersion|latest\.json|\.update-backup|CLIP2MD_STATIC_BASE_URL|clip2mdIntegratedDesktop|sourceMappingURL=|sync\/client-info|ClientInfoReporter|collectClientInfo|getClientInfo|client-info-v1|clip2md-client-info|DesktopClientSnapshot|clipmd-desktop-tools|CompanionHost|DesktopSettingsPage|LocalRecoveryDispatch|FavoriteLinkImporter|local-recovery|local-retries|favorites\/preflight|clipmd-desktop|clipmd-local-records|local-retry-failed|clip2md:companion-|plugin-dependency|website-stubs|desktop-local-ai-v1|clip2md-desktop:v1/i;
const forbiddenReadme = /automatically (?:reports|updates) plugin\/Obsidian versions|自动更新插件与 Obsidian 版本|绑定后的基础运行信息会自动更新|clipmd-desktop-tools|Desktop Tools|本地剪藏扩展|whisper-cli|yt-dlp/i;

function fail(message) {
  throw new Error(`官方市场构建校验失败：${message}`);
}

function read(relativePath) {
  const filePath = path.join(root, relativePath);
  if (!fs.existsSync(filePath)) {
    fail(`缺少 ${relativePath}`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function readJson(relativePath) {
  try {
    return JSON.parse(read(relativePath));
  } catch (error) {
    fail(`${relativePath} 不是有效 JSON：${error.message}`);
  }
}

const manifest = readJson('manifest.json');
const packageJson = readJson('package.json');
for (const file of requiredFiles) read(file);
for (const file of sourceFiles) read(file);

if (manifest.version !== packageJson.version) {
  fail(`manifest/package 版本不一致（${manifest.version} / ${packageJson.version}）`);
}
if (manifest.clip2mdChannel !== 'market') {
  fail(`manifest.clip2mdChannel 必须为 market，实际为 ${manifest.clip2mdChannel}`);
}
if (manifest.id !== 'clipmd'
    || !/^[a-z-]+$/.test(manifest.id)
    || manifest.id.endsWith('plugin')
    || manifest.id.includes('obsidian')) {
  fail(`插件 ID 必须为符合 Obsidian 官方规则的 clipmd，实际为 ${manifest.id}`);
}
if (packageJson.name !== manifest.id) {
  fail(`package.json name 必须与 manifest.id 一致（${packageJson.name} / ${manifest.id}）`);
}
if (manifest.minAppVersion !== '1.13.1') {
  fail(`最低 Obsidian 版本必须为 1.13.1，实际为 ${manifest.minAppVersion}`);
}
if (manifest.isDesktopOnly !== false) {
  fail('插件未声明为移动端兼容（isDesktopOnly 必须为 false）');
}
if (typeof manifest.description !== 'string'
    || manifest.description.length > 250
    || !manifest.description.endsWith('.')
    || manifest.description.endsWith('。')
    || /obsidian/i.test(manifest.description)
    || /\bplugin\b/i.test(manifest.description)
    || manifest.description.trim().toLowerCase().startsWith(String(manifest.name || '').trim().toLowerCase())) {
  fail('manifest.description 必须不超过 250 字符、以英文句号结尾，且不能包含 Obsidian/plugin 或以插件名开头');
}
if (packageJson.scripts?.deploy) {
  fail('package.json 仍引用不存在的 deploy.sh');
}
if (packageJson.scripts?.verify !== 'npm run typecheck && npm test && npm run lint && npm run build && node scripts/verify-market-build.mjs && node scripts/smoke-market-bundle.mjs') {
  fail('package.json 缺少标准 verify 命令');
}
for (const removed of removedPaths) {
  if (fs.existsSync(path.join(root, removed))) {
    fail(`市场源码仍包含应移除的模块或目录：${removed}`);
  }
}

const mainSource = read('src/main.ts');
if (/\b(?:BUILD_CHANNEL|startIntegratedDesktop|integratedDesktop)\b|website-integration/.test(mainSource)) {
  fail('主插件入口仍包含网站版桌面运行时引用');
}
const settingsSource = read('src/settings.ts');
const backupSource = read('src/config-backup.ts');
if (!/getSettingDefinitions\s*\(\)\s*:\s*SettingDefinitionItem\[\]/.test(settingsSource)
    || !/extends\s+SettingPage/.test(settingsSource)
    || !/type:\s*['"]page['"]/.test(settingsSource)) {
  fail('设置页必须使用 Obsidian 1.13+ 声明式设置入口，并通过 SettingPage 承载动态内容');
}
const settingTabSource = settingsSource.slice(settingsSource.indexOf('export class BijiSyncSettingTab'));
if (/\n\s+display\s*\(\)\s*:\s*void\s*\{/.test(settingTabSource)) {
  fail('PluginSettingTab 在 Obsidian 1.13+ 不得保留已弃用的 display() 回退');
}
if (!/sanitizeConfigForBackup\(data\)/.test(mainSource)
    || /JSON\.stringify\(data\s*,/.test(mainSource)
    || !/const SHAREABLE_KEYS\s*=\s*\[/.test(backupSource)
    || !/Object\.prototype\.hasOwnProperty\.call\(source, key\)/.test(backupSource)
    || /['"](?:apiKey|pendingAcks|cursor|taskFileMap)['"]/.test(backupSource)) {
  fail('配置备份未确认剔除 API Key');
}
if (!/CONFIG_BACKUP_DIR\s*=\s*["']\.clip2md-config-backup["']/.test(mainSource)
    || !/restoreConfigFromBackup|PersistentConfig/.test(mainSource)) {
  fail('配置备份/恢复逻辑不完整');
}

const allTsFiles = fs.readdirSync(path.join(root, 'src'))
  .filter(name => name.endsWith('.ts'))
  .map(name => `src/${name}`);
for (const file of [...new Set([...sourceFiles, ...allTsFiles]), 'main.js']) {
  const match = read(file).match(forbidden);
  if (match) {
    fail(`${file} 包含禁止的更新器、客户端遥测、本地剪藏桥接或 source map 标识（${match[0]}）`);
  }
}
const readmeMatch = read('README.md').match(forbiddenReadme);
if (readmeMatch) {
  fail(`README.md 仍包含禁止的客户端自动遥测或桌面扩展描述（${readmeMatch[0]}）`);
}

const mainHash = crypto.createHash('sha256').update(read('main.js')).digest('hex');
console.log(`✓ 官方市场构建校验通过：${root}（main.js SHA-256 ${mainHash}）`);
