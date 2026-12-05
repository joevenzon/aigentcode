import { context } from 'esbuild';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

async function writeDependencyNotices(metafile) {
  const roots = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const segments = input.replaceAll('\\', '/').split('/');
    const index = segments.lastIndexOf('node_modules');
    if (index >= 0) roots.add(segments.slice(0, index + (segments[index + 1].startsWith('@') ? 3 : 2)).join('/'));
  }
  const notices = await Promise.all([...roots].sort().map(async root => {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const licenses = (await readdir(root)).filter(file => /^(licen[sc]e|copying)([._-].*)?$/i.test(file));
    const texts = await Promise.all(licenses.map(file => readFile(join(root, file), 'utf8')));
    return `${pkg.name} ${pkg.version}\nLicense: ${pkg.license ?? 'See package license'}\n\n${texts.join('\n\n')}`;
  }));
  await writeFile('THIRD_PARTY_NOTICES.txt', 'Licenses for dependencies bundled in Aigent Chat\n\n' + notices.join('\n\n' + '='.repeat(72) + '\n\n'));
}
const metafiles = new Map();
let noticeWrites = Promise.resolve();
function noticesPlugin(name) {
  return { name: 'dependency-notices', setup(plugin) {
    plugin.onEnd(async result => {
      if (!result.metafile) return;
      metafiles.set(name, result.metafile);
      noticeWrites = noticeWrites.then(() => writeDependencyNotices({
        inputs: Object.assign({}, ...[...metafiles.values()].map(file => file.inputs))
      }));
      await noticeWrites;
    });
  } };
}
const extensionBuild = await context({
  entryPoints: ['src/extension.ts'], bundle: true, platform: 'node', format: 'cjs',
  target: 'node20', outfile: 'dist/extension.js', external: ['vscode'],
  sourcemap: true, minify: !process.argv.includes('--watch'), logLevel: 'info', metafile: true,
  plugins: [noticesPlugin('extension')]
});
const webviewBuild = await context({
  entryPoints: ['media/app.js'], bundle: true, platform: 'browser', format: 'iife',
  target: 'es2022', outfile: 'dist/webview.js', sourcemap: true,
  minify: !process.argv.includes('--watch'), logLevel: 'info', metafile: true,
  plugins: [noticesPlugin('webview')]
});
if (process.argv.includes('--watch')) { await extensionBuild.watch(); await webviewBuild.watch(); }
else {
  try { await extensionBuild.rebuild(); await webviewBuild.rebuild(); }
  finally { await extensionBuild.dispose(); await webviewBuild.dispose(); }
}
