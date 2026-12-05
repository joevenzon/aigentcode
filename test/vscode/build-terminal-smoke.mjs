import { build } from 'esbuild';

// Bundle the smoke suite so the VS Code test host only needs the stable vscode module.
await build({ entryPoints: ['test/vscode/terminal-smoke.ts'], bundle: true, platform: 'node',
  format: 'cjs', target: 'node20', external: ['vscode'], outfile: '.test-out/vscode-terminal-smoke.cjs' });
